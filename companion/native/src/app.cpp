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
#include <iterator>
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
#include <exoui/motion.hpp>
#include <exoui/feedback.hpp>
#include "emergmesh/live.hpp"
#include "emergmesh/personal_workspace.hpp"
#include "emergmesh/context_panel.hpp"
#include "emergmesh/topology_view.hpp"
#include <tuple>
#include "emergmesh/core.hpp"
#include "emergmesh/platform.hpp"
#include "emergmesh/voice_module.hpp"

namespace em=emergmesh;
namespace os=emergmesh::platform;
namespace xu=exoui;
using xu::Rect;
using xu::Icon;
using xu::Color;
namespace {
constexpr wchar_t AppClass[]=L"EmergMesh.ExoUI.Companion.060";
constexpr UINT QaMessage=WM_APP+0x60,RefreshMessage=WM_APP+0x62,FaultMessage=WM_APP+0x63;
constexpr UINT_PTR RefreshTimer=0xE401,MotionTimer=0xE403,InputTimer=0xE404;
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
    static xu::FeedbackOptions feedbackOptions;
    bool run(HWND owner,std::wstring title,std::wstring first,std::wstring second={},bool secret=false){
        password=secret;xu::DialogOptions options;options.title=s(title);options.appearance=appearance;options.feedback=feedbackOptions;
        options.fields.push_back({s(first),s(a),{},false,false,false});
        if(!second.empty())options.fields.push_back({s(second),s(b),{},secret,false,false});
        auto result=xu::showDialog(owner,std::move(options));if(result.accepted){a=w(result.values[0]);if(result.values.size()>1)b=w(result.values[1]);}
        if(secret&&result.values.size()>1&&!result.values[1].empty())SecureZeroMemory(result.values[1].data(),result.values[1].size());
        return result.accepted;
    }
    ~Prompt(){if(password&&!b.empty())SecureZeroMemory(b.data(),b.size()*sizeof(wchar_t));}
};
xu::Theme Prompt::appearance=xu::theme();
xu::FeedbackOptions Prompt::feedbackOptions{};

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
    em::Core core;em::Snapshot snapshot;os::Agent agent;os::Settings settings;em::VoiceModule voice;
    em::TopologyView topologyView;bool topologyFullscreen{},topologyWasFullscreen{};
    xu::Surface surface;xu::Win32Host graphics;xu::Theme theme{xu::theme()};xu::ShellLayout layout;NavState focus;
    xu::Transition pageMotion{xu::TransitionKind::Page},zephyrMotion{xu::TransitionKind::Panel},modalMotion{xu::TransitionKind::Dialog};
    xu::PanelMotion contextMotion;xu::AdaptiveShellLayout contextResolved;
    bool contextRestoreFocusPending{},contextOpenFocusPending{};std::string contextOpenerFocus;
    std::string renderedRoute,renderedModal;Rect rememberedContext{};bool rememberedContextOverlay{},motionTimerRunning{};
    std::chrono::steady_clock::time_point lastMotionTick{};
    std::vector<Rect> chromeControls;
    std::array<View,5> views{};std::map<int,AppAction> buttons;std::map<int,std::function<void()>> actions;
    std::vector<TableRow> tableRows;std::vector<std::string> tableColumns;std::function<void(const std::string&)> activateRow;
    std::map<std::string,std::string> terminalHistory;std::vector<em::FileEntry> currentFiles;
    std::set<std::string> readNotifications,locallyStopped,pendingStops;
    std::string organizationFilter,filesPath="/workspace",filePreview,banner,qaPath,visualPath,benchmarkPath;bool benchmarkWritten{};
    std::string tableSelected,tableKey,terminalInputKey,zephyrReturnFocus,modalReturnFocus,modal,homeQuery,commandQuery,deviceAvailability="all",peopleStatus="all";
    std::map<std::string,std::string> tableSelections;std::map<std::string,std::wstring> terminalDrafts;
    int nextId{2000},processExitCode{};bool building{},buildingPanel{},buildingContext{},zephyr{},narrowContextOpen{},fullscreen{},exitRequested{},dragging{},qa{},quiet{},visual{},allowSoftwareQa{};
    bool uiFaulted{},faultQueued{},recoveringFault{},hotkeyRegistered{},searchUsed{},inputUsed{},initialized{};
    bool compact{},vpn{true},visualMotionProbe{},controlledRenderDpi{};Rect graphHit{};
    float dpi{96},splitStart{},splitWidth{};WINDOWPLACEMENT previousPlacement{};LONG_PTR previousStyle{};std::uint64_t commandNumber{};
    std::string nextSessionQuality{"balanced"},liveLabEndpoint;bool nextSessionAudio{},liveRequested{};
    explicit Application(std::filesystem::path profile):agent(std::move(profile)){
        previousPlacement.length=sizeof(previousPlacement);topologyView.setProfileDirectory(agent.profilePath());topologyView.onSelect([this](std::string_view id){views[2].selected=std::string(id);});settings=agent.loadSettings(&banner);settings.contextWidth=std::clamp(settings.contextWidth,210,390);compact=settings.compact;
        views[1].context="all";views[2].context="topology";views[4].context="general";
        em::Role role=em::Role::Admin;if(settings.role=="manager")role=em::Role::Manager;else if(settings.role=="lead")role=em::Role::Lead;else if(settings.role=="employee")role=em::Role::Employee;
        core.setRole(role);core.setMode(settings.mode=="live"?em::Mode::Live:em::Mode::Demo);snapshot=core.snapshot();
    }
    ~Application() noexcept {
        // Initialization and shortcut callbacks may throw before the normal quit
        // path. Never leave a live HWND pointing at this stack-owned instance.
        exitRequested=true;initialized=false;voice.stop();
        const auto owned=window;
        if(owned&&IsWindow(owned)){
            KillTimer(owned,RefreshTimer);KillTimer(owned,MotionTimer);KillTimer(owned,InputTimer);
            if(hotkeyRegistered)UnregisterHotKey(owned,EmergencyHotkey);
            if(GetCapture()==owned)ReleaseCapture();
        }
        hotkeyRegistered=false;try{core.disconnectLive();}catch(...){}agent.shutdown();graphics.detach();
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
    void refreshSnapshot(){const bool voiceChanged=voice.poll();if(building||qa||exitRequested||uiFaulted||!IsWindowEnabled(window))return;if(voiceChanged&&focus.active==4&&view().context=="voice")rebuild();if(applySnapshot(core.snapshot())){if(!isDemo())banner.clear();rebuild();}}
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
        dpi=static_cast<float>(os::dpiForWindow(window));std::string error;if(!xu::configureClientChrome(window,&error)){banner=error;return false;}xu::Win32HostOptions graphicsOptions;graphicsOptions.retainPresentedFrame=qa||visual;if(!graphics.attach(window,graphicsOptions,&error)){banner=error;return false;}
        agent.initialize(window,instance,wc.hIcon,{[this]{agent.showWindow();},[this]{agent.showWindow();toggleZephyr();},[this]{quit();}},&error);agent.setPreferences(settings);if(!error.empty())banner=error;
        const auto placement=settings.windowplacement.valid?settings.windowplacement:os::captureWindowPlacement(window);os::restoreWindowPlacement(window,placement);
        initialized=true;applyTheme();ShowWindow(window,visual?SW_SHOWNOACTIVATE:placement.maximized?SW_SHOWMAXIMIZED:show);UpdateWindow(window);SetTimer(window,RefreshTimer,1000,nullptr);SetTimer(window,InputTimer,50,nullptr);
        hotkeyRegistered=RegisterHotKey(window,EmergencyHotkey,MOD_CONTROL|MOD_ALT|MOD_NOREPEAT,'Q')!=FALSE;
        if(qa||visual)PostMessageW(window,QaMessage,0,0);else resumeLiveSource();return true;
    }
    void applyTheme(){theme=xu::theme(settings.theme=="light"?xu::Appearance::Daylight:xu::Appearance::Obsidian);theme.compact=compact;theme.reducedMotion=settings.reducedMotion;Prompt::appearance=theme;Prompt::feedbackOptions={settings.sound&&!settings.dnd&&!quiet,static_cast<float>(settings.volume)};BOOL dark=settings.theme!="light";DwmSetWindowAttribute(window,20,&dark,sizeof(dark));agent.setPreferences(settings);rebuild();}
    void selectSection(size_t index){if(index>=5)return;if(topologyFullscreen)toggleTopologyFullscreen();focus.select(index);narrowContextOpen=false;contextOpenFocusPending=false;modal.clear();rebuild();}
    void selectContext(const std::string& context){view().context=context;view().selected.clear();view().query.clear();view().sortColumn=0;filePreview.clear();if(layout.contextOverlay)narrowContextOpen=false;rebuild();}
    void selectDevice(const std::string& id){views[1].selected=id;views[1].tab="overview";focus.select(1);filePreview.clear();filesPath="/workspace";narrowContextOpen=false;modal.clear();rebuild();}
    bool contextHasFocus() const{
        const auto id=surface.focusId();if(id.empty())return false;const auto clip=contextMotion.frame().clip;
        for(const auto& node:surface.accessibility())if(node.id==id)return clip.contains({node.bounds.x+node.bounds.w*.5f,node.bounds.y+node.bounds.h*.5f});
        return false;
    }
    void requestContextExpansion(bool expanded){
        cancelGraphGesture();if(dragging){dragging=false;if(GetCapture()==window)ReleaseCapture();}
        if(expanded){contextOpenerFocus=surface.focusId();contextOpenFocusPending=true;contextRestoreFocusPending=false;}
        else{contextRestoreFocusPending=contextHasFocus()||rememberedContextOverlay;contextOpenFocusPending=false;}
        em::requestContextPanelExpansion(settings,narrowContextOpen,expanded);save();rebuild();
    }
    void openModal(std::string name){cancelGraphGesture();if(modal.empty())modalReturnFocus=surface.focusId();modal=std::move(name);}
    void toggleZephyr(){cancelGraphGesture();if(!zephyr)zephyrReturnFocus=modal.empty()?surface.focusId():modalReturnFocus;zephyr=!zephyr;modal.clear();rebuild();surface.setFocus(zephyr?"zephyr-close":zephyrReturnFocus);InvalidateRect(window,nullptr,FALSE);}
    void quit(){cancelGraphGesture();exitRequested=true;KillTimer(window,RefreshTimer);KillTimer(window,MotionTimer);KillTimer(window,InputTimer);stopAll(false);if(fullscreen)toggleFullscreen();settings.windowplacement=os::captureWindowPlacement(window);save();saveTopology();core.disconnectLive();agent.shutdown();DestroyWindow(window);}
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
        xu::TableOptions options;options.rowHeight=47;options.controlledSelection=true;options.controlledSort=true;options.selectedId=tableSelected;options.sortKey=std::to_string(sort);options.ascending=asc;options.singleClickActivate=false;
        options.onSelect=[this,key](std::string_view id){tableSelected=std::string(id);tableSelections[key]=tableSelected;};options.onActivate=[this](std::string_view id){if(activateRow){auto fn=activateRow;fn(std::string(id));}};options.onSort=[this](std::string_view key,bool asc){view().sortColumn=std::stoi(std::string(key));view().ascending=asc;rebuild();};
        surface.table("table-"+key,r,std::move(cols),std::move(items),options);
    }
    Rect body(float header=130) const{auto r=layout.workspace;r.x+=24;r.w=std::max(1.f,r.w-48);r.y+=header;r.h=std::max(1.f,r.h-header-24);return r;}
    void heading(std::string title,std::string subtitle){auto r=layout.workspace;const float breadcrumbInset=focus.active>0&&!contextMotion.visible()?16.f:0.f;label(RootNames[focus.active],{r.x+24+breadcrumbInset,r.y+10,100,20},10,false,theme.muted);glyph(Icon::ChevronRight,{r.x+121+breadcrumbInset,r.y+13,10,10});label("Рабочее пространство",{r.x+145+breadcrumbInset,r.y+10,r.w-240-breadcrumbInset,20},10);mono(isDemo()?"ДЕМО":"LIVE",{r.right()-52,r.y+10,36,20},9);line(r.x,r.y+32,r.right(),r.y+32,theme.border);label(std::move(title),{r.x+24,r.y+56,r.w-48,31},20,true);label(std::move(subtitle),{r.x+24,r.y+91,r.w-48,24},12,false,theme.muted);}
    std::vector<const em::Device*> visibleDevices() const{std::vector<const em::Device*> result;for(const auto& d:snapshot.devices){if(!org(d)||!matches(d.name+" "+d.platform+" "+d.kind,views[1].query))continue;const auto& context=views[1].context;if(context=="mine"&&d.ownerId!=snapshot.persona.id)continue;if(context!="all"&&context!="mine"&&context!="groups"&&context!=d.kind)continue;if(deviceAvailability=="online"&&d.status=="offline")continue;if(deviceAvailability=="offline"&&d.status!="offline")continue;result.push_back(&d);}return result;}
    std::vector<TableRow> deviceRows(const std::vector<const em::Device*>& devices){std::vector<TableRow> rows;for(auto* d:devices)rows.push_back({d->id,{d->name,d->platform,statusName(d->status),metric(d->cpu),metric(d->latency," мс")}});return rows;}


    void context(){
        auto r=layout.context;if(r.w<1||focus.active==0)return;buildingContext=true;surface.pushScope("context");
        shape(r,theme.surface);line(r.right(),r.y,r.right(),r.bottom(),theme.border);
        label(RootNames[focus.active],{r.x+20,r.y+21,r.w-66,27},16,true);
        button(111,"Свернуть контекстную панель",{r.right()-46,r.y+18,32,32},[this]{requestContextExpansion(false);},Icon::PanelClose,false,false,true);
        ensureSearch({r.x+14,r.y+62,r.w-28,34});
        struct Item {std::string id,label;Icon icon;};std::vector<Item> items;
        if(focus.active==1)items={{"all","Все устройства",Icon::Monitor},{"mine","Мои устройства",Icon::User},{"workstation","Рабочие компьютеры",Icon::Monitor},{"server","Серверы",Icon::Server},{"vm","Виртуальные машины",Icon::Layers},{"container","Контейнеры",Icon::Box},{"mobile","Мобильные устройства",Icon::Phone},{"groups","Группы устройств",Icon::Folder}};
        if(focus.active==2)items={{"overview","Обзор сети",Icon::Activity},{"nodes","Узлы EmergMesh",Icon::Server},{"topology","Топология",Icon::Network},{"connections","Подключения",Icon::Cable},{"vpn","VPN",Icon::Shield},{"resources","Сетевые ресурсы",Icon::Folder},{"diagnostics","Диагностика",Icon::Activity},{"policies","Политики",Icon::Lock}};
        if(focus.active==3)items={{"overview","Обзор организации",Icon::Organization},{"people","Сотрудники",Icon::Users},{"tasks","Рабочие задачи",Icon::Check},{"schedule","Расписание",Icon::Calendar},{"requests","Заявки",Icon::File},{"reports","Отчёты",Icon::Chart}};
        if(focus.active==4)items={{"general","Общие",Icon::Sliders},{"profile","Профиль",Icon::User},{"appearance","Внешний вид",Icon::Sun},{"sound","Звук",Icon::Volume},{"voice","Голосовой перевод",Icon::Volume},{"shortcuts","Горячие клавиши",Icon::Keyboard},{"notifications","Уведомления",Icon::Bell},{"security","Безопасность",Icon::Shield},{"permissions","Роли и разрешения",Icon::Lock},{"policies","Политики",Icon::File},{"integrations","Интеграции",Icon::Plug},{"plugins","Плагины",Icon::Layers},{"updates","Обновления",Icon::Download},{"diagnostics","Диагностика",Icon::Activity},{"zephyr","Zephyr",Icon::Wind},{"about","Информация о системе",Icon::Info}};
        const float content=items.size()*39.f+(focus.active==1?snapshot.devices.size()*39.f+55:focus.active==3?(snapshot.departments.size()+snapshot.organizations.size())*39.f+55:150);
        const auto frameWidth=r.w;
        const auto contentArea=surface.beginScroll("context-scroll-"+std::to_string(focus.active),{r.x+8,r.y+110,r.w-16,std::max(30.f,r.h-158)},content);
        r.w=contentArea.w+16;
        float y=r.y+110;
        for(const auto& item:items){if(focus.active==4&&!matches(item.label,view().query))continue;
            button(item.label,{r.x+8,y,r.w-24,39},[this,id=item.id]{selectContext(id);},item.icon,view().context==item.id&&view().selected.empty());
            if(focus.active==1&&item.id!="groups"){int n=0;for(const auto& d:snapshot.devices)if(org(d)&&(item.id=="all"||(item.id=="mine"&&d.ownerId==snapshot.persona.id)||item.id==d.kind))++n;mono(isDemo()?std::to_string(n):"—",{r.right()-44,y+12,26,17},10);}
            y+=39;
        }
        if(focus.active==1){y+=24;mono(isDemo()?"УСТРОЙСТВА":"НЕТ ИСТОЧНИКА УЗЛОВ",{r.x+40,y,r.w-80,22},10);if(isDemo())glyph(Icon::ChevronDown,{r.x+20,y+3,12,12});y+=32;
            for(const auto& d:snapshot.devices)if(org(d)&&matches(d.name+" "+d.platform,view().query)){button(d.name,{r.x+8,y,r.w-24,39},[this,id=d.id]{selectDevice(id);},deviceIcon(d.kind),views[1].selected==d.id);shape({r.right()-34,y+18,4,4},d.status=="offline"?theme.muted:d.status=="warning"?theme.warning:theme.mint,false,2);y+=39;}}
        if(focus.active==2){y+=25;mono("ДОСТУПНАЯ СЕТЬ",{r.x+20,y,r.w-40,20},10);y+=34;glyph(Icon::ShieldCheck,{r.x+20,y+2,22,22},theme.mint);label("EmergMesh",{r.x+52,y,r.w-68,24},13);label(isDemo()?std::to_string(snapshot.devices.size())+" узлов · "+std::to_string(snapshot.connections.size())+" соединений":"Наблюдаемая сеть не предоставлена",{r.x+52,y+26,r.w-62,22},10,false,theme.muted);mono(isDemo()?"СИНТЕТИЧЕСКАЯ ТОПОЛОГИЯ":"НЕТ ИСТОЧНИКА УЗЛОВ",{r.x+20,y+57,r.w-40,22},8);}
        if(focus.active==3){y+=24;mono("СТРУКТУРА",{r.x+40,y,r.w-60,22},10);glyph(Icon::ChevronDown,{r.x+20,y+3,12,12});y+=28;
            for(const auto& o:snapshot.organizations){if(!organizationFilter.empty()&&o.id!=organizationFilter)continue;button(o.name,{r.x+8,y,r.w-24,39},[this,id=o.id]{organizationFilter=id;rebuild();},Icon::Organization);y+=39;
                for(const auto& d:snapshot.departments)if(d.organizationId==o.id){button(d.name,{r.x+26,y,r.w-42,39},[this,id=d.id]{selectContext("department:"+id);},Icon::Folder,view().context=="department:"+d.id);int count=0;for(const auto& p:snapshot.people)if(p.departmentId==d.id)++count;mono(std::to_string(count),{r.right()-42,y+13,24,16},10);y+=39;}}}
        surface.endScroll();r.w=frameWidth;line(r.x,r.bottom()-48,r.right(),r.bottom()-48,theme.border);glyph(Icon::Shield,{r.x+20,r.bottom()-31,14,14});label(snapshot.persona.scopeLabel,{r.x+43,r.bottom()-32,r.w-58,23},10,false,theme.muted);surface.popScope();buildingContext=false;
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
        xu::TableOptions options;options.rowHeight=compact?47:62;options.singleClickActivate=false;options.controlledSelection=true;options.controlledSort=!home;options.selectedId=tableSelections[id];options.sortKey=home?"":std::to_string(view().sortColumn);options.ascending=view().ascending;options.onActivate=[this](std::string_view key){selectDevice(std::string(key));};options.onSelect=[this,id](std::string_view key){tableSelected=std::string(key);tableSelections[id]=tableSelected;};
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
        if(!isDemo()){liveOverview();return;}
        auto work=surface.beginScroll("home-page",layout.workspace,1100);
        const float pad=work.w<700?20.f:30.f;Rect r{work.x+pad,work.y+30,work.w-pad*2,work.h-50};
        const bool sidebar=r.w>1000;const float mainW=sidebar?r.w-338:r.w;const float sideX=r.x+mainW+52,sideW=sidebar?286:0;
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
    void disconnectLive(bool announce=true){
        core.disconnectLive();liveRequested=false;applySnapshot(core.snapshot(),true);
        if(announce)banner="Live отключён локально. Полученные строки скрыты, запросы прекращены.";
        rebuild();
    }
    void resumeLiveSource(){
        const auto savedMode=settings.mode=="live"?em::Mode::Live:em::Mode::Demo;
        if(savedMode!=em::Mode::Live||settings.endpoint.empty()||qa||visual)return;
        try{
            std::string error;auto credential=agent.readCredential(endpointCredentialScope(settings.endpoint),&error);
            const bool present=credential&&!credential->secret.empty();credential.reset();
            if(em::shouldResumePersonalSource(savedMode,!settings.endpoint.empty(),present,qa||visual))connectLive(false);
            else {banner="Для входа нужен токен текущего источника. Нажмите «Войти».";rebuild();}
        }catch(...){banner="Не удалось прочитать авторизацию текущего источника. Нажмите «Войти», чтобы проверить настройки.";rebuild();}
    }
    void connectLive(bool interactive=true){
        // Repeated clicks must not create another worker or replace its scope.
        if(liveRequested)return;
        if(settings.endpoint.empty()){if(interactive){focus.select(4);views[4].context="integrations";say("Укажите адрес доверенного сервиса, затем войдите со своим токеном.");}return;}
        const auto endpoint=settings.endpoint;const bool lab=endpoint.starts_with("http://");
        try{
            const auto scope=endpointCredentialScope(endpoint);std::string error;auto credential=agent.readCredential(scope,&error);
            if(!credential||credential->secret.empty()){
                credential.reset();
                if(interactive)credentialDialog(true);
                else {banner="Для входа нужен токен текущего источника. Нажмите «Войти».";rebuild();}
                return;
            }
            credential.reset();
            auto channel=em::makeWinHttpGateway(endpoint,[this,scope]{std::string error;auto value=agent.readCredential(scope,&error);if(!value)return em::GatewayCredential{};return em::GatewayCredential(std::span<const std::uint8_t>(value->secret));},lab);
            if(isDemo()&&!stopAll(false)){if(interactive)say("Подключение ожидает завершения демонстрационных сеансов.");return;}
            core.installLiveTransport(em::makeR05Transport({endpoint,lab,2000,10000},std::move(channel)));
            liveRequested=true;applySnapshot(core.snapshot(),true);settings.mode="live";organizationFilter.clear();for(auto& v:views){v.selected.clear();v.query.clear();}
            focus.select(0);modal.clear();narrowContextOpen=false;banner="Проверяем доступ к вашим рабочим пространствам…";save();rebuild();
        }catch(const std::exception&){
            banner="Не удалось войти. Проверьте адрес доверенного сервиса и токен текущего источника.";
            if(interactive)say(banner);else rebuild();
        }
    }
    void unavailableLive(const std::string& title,const std::string& explanation){
        heading(title,"Live · доступные данные определяет контракт подключённого сервиса");auto r=body();
        glyph(Icon::Plug,{r.x,r.y+12,36,36},theme.muted);label("Источник ещё не подключён",{r.x+54,r.y+8,r.w-54,32},18,true);
        label(explanation,{r.x+54,r.y+56,r.w-72,110},13,false,theme.muted);
        primary("live-registry","Открыть доступный реестр",{r.x+54,r.y+185,std::min(280.f,r.w-72),36},[this]{selectSection(1);},Icon::Layers);
    }
    void liveOverview(bool workspacePage=false){
        const auto personal=em::personalWorkspaceView(snapshot,!settings.endpoint.empty(),liveRequested);
        heading(personal.title,snapshot.sourceIsolatedLab?"Изолированный стенд · только чтение":workspacePage?"Доступные вам рабочие пространства":"Персональный доступ");
        const auto viewport=body();
        const float singleIdHeight=personal.status==em::PersonalWorkspaceStatus::Single?std::max(64.f,std::ceil(personal.workspaces.front().id.size()*16.f/std::max(64.f,viewport.w-96))*24.f):64.f;
        auto r=surface.beginScroll("live-overview",viewport,personal.status==em::PersonalWorkspaceStatus::Multiple?940.f:670.f+singleIdHeight-64.f);ScrollFinish finish{surface};
        float y=r.y+6;
        label(personal.message,{r.x,y,r.w,90},13,false,theme.muted);y+=106;
        if(personal.status==em::PersonalWorkspaceStatus::NeedsSource){
            primary("live-settings","Настроить источник",{r.x,y,std::min(230.f,r.w),36},[this]{selectSection(4);views[4].context="integrations";rebuild();},Icon::Settings);
        }else{
            const bool tokenRequired=personal.status==em::PersonalWorkspaceStatus::Denied||personal.status==em::PersonalWorkspaceStatus::CredentialRequired;
            if(tokenRequired){
                primary("live-credential","Обновить токен",{r.x,y,std::min(210.f,r.w),36},[this]{credentialDialog(true);},Icon::Key);
                y+=48;
            }
            if(personal.canStop)primary("live-disconnect",personal.status==em::PersonalWorkspaceStatus::Checking?"Отменить":"Отключить",{r.x,y,std::min(175.f,r.w),36},[this]{disconnectLive();},Icon::Stop);
            else primary("live-connect","Войти",{r.x,y,std::min(175.f,r.w),36},[this]{connectLive();},Icon::Plug);
            if(r.w<415)y+=48;
            const float settingsX=r.w<415?r.x:r.x+187;
            subtle("live-settings","Настройки источника",{settingsX,y,std::min(210.f,r.w<415?r.w:r.w-187),36},[this]{selectSection(4);views[4].context="integrations";rebuild();},Icon::Settings);
        }
        y+=64;
        if(personal.status!=em::PersonalWorkspaceStatus::Multiple){
            // A previous multi-row selection is no longer an authorized target.
            tableRows.clear();tableSelected.clear();activateRow={};
            if(!tableKey.empty())tableSelections.erase(tableKey);
        }
        if(personal.status==em::PersonalWorkspaceStatus::Single){
            const auto& item=personal.workspaces.front();
            const float cardHeight=singleIdHeight+114;
            shape({r.x,y,r.w,cardHeight},theme.surface,false,8);shape({r.x,y,r.w,cardHeight},theme.border,true,8);
            glyph(Icon::Layers,{r.x+18,y+21,28,28},theme.mint);
            label(item.id,{r.x+62,y+16,std::max(1.f,r.w-80),singleIdHeight},16,true);
            label(item.desiredActive?"Желаемое состояние: активное":"Желаемое состояние: приостановленное",{r.x+18,y+singleIdHeight+30,r.w-36,40},12,false,theme.muted);
            mono("Версия записи: "+std::to_string(item.epoch),{r.x+18,y+singleIdHeight+81,r.w-36,22},10);y+=cardHeight+24;
        }else if(personal.status==em::PersonalWorkspaceStatus::Multiple){
            label("Доступные рабочие пространства · "+std::to_string(personal.workspaces.size()),{r.x,y,r.w,30},15,true);y+=42;
            std::vector<TableRow> rows;for(const auto& item:personal.workspaces)rows.push_back({item.id,{item.id,item.desiredActive?"Активное":"Приостановленное",std::to_string(item.epoch)}});
            table({"РАБОЧЕЕ ПРОСТРАНСТВО","ЖЕЛАЕМОЕ СОСТОЯНИЕ","ЭПОХА"},std::move(rows),{r.x,y,r.w,320});y+=344;
        }
        if(personal.authorized&&!personal.workspaces.empty()){
            label("Подключение к рабочему столу пока не предоставлено этим источником. Состояние питания и готовность ОС не получены.",{r.x,y,r.w,85},13,false,theme.muted);y+=104;
        }
        line(r.x,y,r.right(),y,theme.border);y+=18;
        label("Источнику разрешено только чтение назначенных рабочих пространств. Действия управления и сведения о других устройствах здесь не предоставляются.",{r.x,y,r.w,76},11,false,theme.muted);
    }

    void devices(){
        if(!isDemo()){liveOverview(true);return;}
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
            r=surface.beginScroll("device-overview-page",r,std::max(r.h,560.f));ScrollFinish scrollFinish{surface};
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
        if(!isDemo()){unavailableLive("Сеть","Контракт наблюдаемой топологии, соединений и телеметрии ещё не предоставлен. Реестр R05 содержит только желаемое состояние рабочих пространств.");return;}
        if(topologyFullscreen){topology({24,layout.top.bottom()+16,layout.width-48,layout.height-layout.top.h-layout.status.h-32});return;}
        static const std::map<std::string,std::string> names={{"overview","Обзор сети"},{"nodes","Узлы EmergMesh"},{"topology","Топология"},{"connections","Подключения"},{"vpn","VPN"},{"resources","Сетевые ресурсы"},{"diagnostics","Диагностика"},{"policies","Политики доступа"}};
        const auto key=view().context;const auto nodes=visibleNetworkDevices();std::set<std::string> ids;for(const auto* d:nodes)ids.insert(d->id);std::size_t edgeCount=0;for(const auto& edge:snapshot.connections)edgeCount+=ids.contains(edge.source)&&ids.contains(edge.target);heading(names.contains(key)?names.at(key):"Сеть",std::to_string(nodes.size())+" узлов · "+std::to_string(edgeCount)+" соединений · "+snapshot.persona.scopeLabel);auto r=body();
        if(key=="policies"){policies(r);return;}
        if(key=="vpn"){setting(r,0,"Демонстрационный VPN",vpn?"Включён в синтетической модели":"Выключен в синтетической модели",vpn?"Выключить":"Включить",[this]{if(isDemo()){vpn=!vpn;rebuild();}else say("Реальный VPN-транспорт ещё не подключён");});label("Реальный туннель требует доверенного сервиса и отдельного адаптера.",{r.x,r.y+130,r.w,44},12,false,theme.muted);return;}
        if(key=="diagnostics"){label("Проверка видимых соединений",{r.x,r.y,r.w,30},18,true);label("Выберите доступный узел. Проверка выполняется внутри синтетической модели.",{r.x,r.y+42,r.w,48},12,false,theme.muted);button("Выбрать узел для диагностики",{r.x,r.y+112,290,36},[this]{diagnoseNetwork();},Icon::Activity);return;}
        if(key=="nodes"||key=="resources"){deviceTable("network-nodes",nodes,r);return;}
        if(key=="overview"||key=="topology"){topology(r);return;}
        connections(r);
    }
    void connections(Rect r){std::vector<TableRow> rows;for(const auto& edge:snapshot.connections){auto name=[&](const std::string& id){for(const auto& d:snapshot.devices)if(d.id==id&&org(d)&&matches(d.name+" "+d.platform,views[2].query))return d.name;return std::string{};};const auto from=name(edge.source),to=name(edge.target);if(from.empty()||to.empty())continue;rows.push_back({edge.id,{from,to,statusName(edge.status),metric(edge.latency," мс"),edge.bandwidth<1?"—":std::to_string(edge.bandwidth)+" Мбит/с",edge.protocol}});}table({"ОТКУДА","КУДА","СОСТОЯНИЕ","ЗАДЕРЖКА","КАНАЛ","ПРОТОКОЛ"},rows,r);}
    void saveTopology(){std::string error;if(topologyView.dirty()&&!topologyView.save(&error)&&!error.empty())banner=error;}
    std::string topologyGroupName() const{
        const auto group=topologyView.graph().grouping();return group=="organization"?"Организации":group=="department"?"Подразделения":group=="site"?"Площадки":group=="subnet"?"Подсети":"Без группировки";
    }
    void toggleTopologyFullscreen(){
        if(!topologyFullscreen){topologyWasFullscreen=fullscreen;topologyFullscreen=true;if(!fullscreen)toggleFullscreen();else rebuild();}
        else{topologyFullscreen=false;if(!topologyWasFullscreen&&fullscreen)toggleFullscreen();else rebuild();}
    }
    void topology(Rect r){
        const auto viewport=r;const bool scrolling=!topologyFullscreen;if(scrolling)r=surface.beginScroll("network-page",viewport,1080);
        std::string warning;topologyView.update(snapshot,(isDemo()?"demo:":"live:"+settings.endpoint+":")+snapshot.persona.id,&warning);if(!warning.empty())banner=warning;
        auto& graph=topologyView.graph();auto devices=visibleNetworkDevices();std::vector<std::string> ids;for(const auto* d:devices)ids.push_back(d->id);graph.setVisibleIds(ids);
        if(!view().selected.empty()&&std::none_of(devices.begin(),devices.end(),[&](const auto* d){return d->id==view().selected;}))view().selected.clear();graph.select(view().selected);
        xu::InputOptions search;search.leadingIcon=Icon::Search;search.placeholder="Найти устройство в сети";search.textStyle=theme.typography(12);const float searchWidth=std::min(330.f,r.w*.45f);
        surface.input("network-query",{r.x,r.y,searchWidth,34},view().query,[this](std::string value){view().query=std::move(value);rebuild();},search);
        label(std::to_string(devices.size())+" узлов · "+(isDemo()?"демонстрация":"подтверждённый источник"),{r.x+searchWidth+14,r.y+7,r.w-searchWidth-14,24},11,false,theme.muted);
        button("Группы: "+topologyGroupName(),{r.x,r.y+46,210,34},[this]{openModal("topology-groups");rebuild();},Icon::Folder);
        button("Автораскладка",{r.x+222,r.y+46,145,34},[this]{topologyView.graph().autoLayout();topologyView.graph().fit();saveTopology();rebuild();},Icon::Network);
        const float fullscreenX=r.right()-40;subtle("topology-fullscreen",topologyFullscreen?"Выйти из топологии на весь экран":"Топология на весь экран",{fullscreenX,r.y+46,40,34},[this]{toggleTopologyFullscreen();},topologyFullscreen?Icon::Close:Icon::Maximize);
        if(r.w>560&&!graph.grouping().empty())subtle("topology-collapse","Свернуть группы",{r.x+379,r.y+46,std::min(155.f,r.w-430),34},[this]{auto& g=topologyView.graph();std::vector<std::string> groupIds;bool all=true;for(const auto& item:g.groups()){groupIds.push_back(item.id);all=all&&item.collapsed;}for(const auto& id:groupIds)g.setCollapsed(id,!all);g.fit();saveTopology();rebuild();},Icon::Layers);
        const bool inspector=!view().selected.empty()&&r.w>760;const float inspectWidth=inspector?280:0;
        const float graphHeight=topologyFullscreen?std::max(210.f,r.h-144):std::max(210.f,std::min(432.f,viewport.h-156.f));Rect frame{r.x,r.y+98,r.w-inspectWidth,graphHeight};surface.outline(frame,theme.border);
        Rect canvas{frame.x+1,frame.y+52,frame.w-2,std::max(1.f,frame.h-53)};auto actualCanvas=canvas;actualCanvas.y-=scrolling?surface.scrollOffset("network-page"):0.f;graph.setViewport(actualCanvas,viewport);
        const float hitLeft=std::max(actualCanvas.x,viewport.x),hitTop=std::max(actualCanvas.y,viewport.y),hitRight=std::min(actualCanvas.right(),viewport.right()),hitBottom=std::min(actualCanvas.bottom(),viewport.bottom());graphHit={hitLeft,hitTop,std::max(0.f,hitRight-hitLeft),std::max(0.f,hitBottom-hitTop)};
        graph.draw(surface,canvas,theme,"topology");
        label("Перетащите узел или свободное поле",{frame.x+14,frame.y+17,std::max(0.f,frame.w-200),23},10,false,theme.muted);
        Rect toolbar{frame.right()-178,frame.y+7,168,38};shape(toolbar,theme.chrome);surface.outline(toolbar,theme.border,1,3);
        subtle("zoom-out","−",{toolbar.x,toolbar.y,34,38},[this]{auto& g=topologyView.graph();const auto v=g.viewport();g.zoomAt({v.x+v.w/2,v.y+v.h/2},1.f/1.2f);saveTopology();rebuild();});
        mono(std::to_string(static_cast<int>(std::lround(graph.zoom()*100)))+"%",{toolbar.x+41,toolbar.y+11,49,22},11,theme.text);
        subtle("zoom-in","+",{toolbar.x+88,toolbar.y,34,38},[this]{auto& g=topologyView.graph();const auto v=g.viewport();g.zoomAt({v.x+v.w/2,v.y+v.h/2},1.2f);saveTopology();rebuild();});
        subtle("zoom-fit","Вместить",{toolbar.x+127,toolbar.y+3,33,32},[this]{topologyView.graph().fit();saveTopology();rebuild();},Icon::Maximize);
        if(inspector){float x=frame.right()+20,y=frame.y+20;const em::Device* selected=nullptr;for(const auto* d:devices)if(d->id==view().selected)selected=d;if(selected){glyph(deviceIcon(selected->kind),{x,y,35,35},theme.accent);label(selected->name,{x,y+53,inspectWidth-36,53},16,true);surface.badge({x,y+110,130,25},statusName(selected->status),statusTone(selected->status));label(selected->platform,{x,y+156,inspectWidth-36,28},12,false,theme.muted);label(selected->address,{x,y+191,inspectWidth-36,28},12,false,theme.muted);label("Отклик: "+metric(selected->latency," мс"),{x,y+224,inspectWidth-36,26},11,false,theme.muted);button("Открыть устройство",{x,y+270,inspectWidth-40,34},[this,id=selected->id]{selectDevice(id);},Icon::Monitor);subtle("clear-node","Закрыть сведения",{x,y+315,inspectWidth-40,30},[this]{view().selected.clear();topologyView.graph().select("");rebuild();},Icon::Close);}}
        const float legendY=frame.bottom()+14;surface.badge({r.x,legendY,90,24},"В сети",xu::Tone::Success);surface.badge({r.x+100,legendY,150,24},"Требует внимания",xu::Tone::Warning);surface.badge({r.x+260,legendY,155,24},"Нет соединения",xu::Tone::Neutral);
        if(r.w>700)label("Колесо: масштаб у курсора",{r.right()-225,legendY,225,24},10,false,theme.muted);
        if(!topologyFullscreen){line(r.x,frame.bottom()+53,r.right(),frame.bottom()+53,theme.border);label("Сетевые соединения",{r.x,frame.bottom()+74,r.w,28},14,true);connections({r.x,frame.bottom()+113,r.w,370});}
        if(scrolling)surface.endScroll();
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
        r=surface.beginScroll("person-overview-page",r,std::max(r.h,560.f));ScrollFinish scrollFinish{surface};
        const float left=r.w>700?r.w*.51f:r.w;label("Основная информация",{r.x,r.y,left,28},14,true);float y=r.y+46;
        for(const auto& [key,value]:std::vector<std::pair<std::string,std::string>>{{"Должность",p.title},{"Подразделение",departmentName(p.departmentId)},{"Email",p.email},{"Расположение",p.location},{"Рабочее время",p.schedule},{"Роль",em::roleName(p.role)}}){label(key,{r.x,y,left*.36f,26},11,false,theme.muted);label(value,{r.x+left*.36f,y,left*.64f-22,28},12);line(r.x,y+37,r.x+left-24,y+37,theme.border.opacity(.65f));y+=51;}
        if(r.w>700){float right=r.x+left+28,width=r.w-left-28;label("Назначенные рабочие места",{right,r.y,width,28},14,true);y=r.y+47;for(const auto& d:snapshot.devices)if(d.ownerId==p.id){glyph(deviceIcon(d.kind),{right,y+9,28,28},theme.muted);subtle("person-node-"+d.id,d.name,{right+28,y,width-28,29},[this,id=d.id]{selectDevice(id);},Icon::None,xu::Align::Start);label(d.platform,{right+40,y+31,width-40,22},10,false,theme.muted);line(right,y+66,right+width,y+66,theme.border.opacity(.65f));y+=82;}}
    }
    void organization(){
        if(!isDemo()){unavailableLive("Организация","R05 не предоставляет организации, подразделения, пользователей и роли. Демонстрационные профили здесь не используются.");return;}
        if(const auto* p=person()){personProfile(*p);return;}
        const auto key=view().context;const std::map<std::string,std::string> names={{"overview","Организация"},{"people","Сотрудники"},{"tasks","Рабочие задачи"},{"schedule","Расписание"},{"requests","Заявки"},{"reports","Отчёты"},{"permissions","Роли и разрешения"}};
        heading(names.contains(key)?names.at(key):"Подразделение",snapshot.persona.scopeLabel+" · "+std::to_string(snapshot.people.size())+" сотрудников в доступной области");auto r=body();
        if(key=="permissions"){permissions(r);return;}
        if(key=="tasks"){std::vector<TableRow> rows;for(const auto& t:snapshot.tasks)if(org(t)&&matches(t.title,view().query))rows.push_back({t.id,{t.title,statusName(t.status),personName(t.ownerId),t.due}});table({"ЗАДАЧА","СТАТУС","НАЗНАЧЕНО","СРОК"},rows,{r.x,r.y,r.w,r.h-52},[this](const auto& id){toggleTask(id);});button("Изменить статус",{r.x,r.bottom()-36,190,34},[this]{toggleTask(selectedRow());},Icon::Check);return;}
        if(key=="requests"){
            button("Создать заявку",{layout.workspace.right()-190,layout.workspace.y+56,165,34},[this]{createRequest();},Icon::Plus);float y=r.y;
            r=surface.beginScroll("requests-page",r,std::max(r.h,snapshot.requests.size()*142.f));
            for(const auto& request:snapshot.requests)if(org(request)&&matches(request.title,view().query)){label(request.title,{r.x,y+14,r.w-230,28},14,true);label(personName(request.ownerId)+" · "+request.createdAt,{r.x,y+47,r.w-230,22},10,false,theme.muted);label(request.description,{r.x,y+80,r.w-230,48},12,false,theme.muted);surface.badge({r.right()-150,y+16,150,26},statusName(request.decision.empty()?request.status:request.decision),statusTone(request.status));
                if(core.can("request.resolve",request.id)){subtle("approve-"+request.id,"Согласовать",{r.right()-213,y+66,106,32},[this,id=request.id,version=request.version]{execute("request.resolve",id,{{"decision","approved"}},version);rebuild();},Icon::Check);subtle("reject-"+request.id,"Отклонить",{r.right()-105,y+66,105,32},[this,id=request.id,version=request.version]{execute("request.resolve",id,{{"decision","rejected"}},version);rebuild();},Icon::Close);}line(r.x,y+137,r.right(),y+137,theme.border);y+=142;}
            surface.endScroll();return;
        }
        if(key=="reports"){float y=r.y;r=surface.beginScroll("reports-page",r,std::max(r.h,snapshot.reports.size()*125.f));for(const auto& report:snapshot.reports)if(org(report)){glyph(Icon::Chart,{r.x,y+13,26,26},theme.accent);label(report.title,{r.x+43,y+8,r.w-230,28},14,true);label(report.period,{r.x+43,y+42,r.w-230,22},10,false,theme.muted);label(report.description,{r.x+43,y+73,r.w-230,40},11,false,theme.muted);label(report.value,{r.right()-160,y+9,160,40},22,true);label(report.trend,{r.right()-160,y+56,160,27},11,false,theme.mint);line(r.x,y+119,r.right(),y+119,theme.border);y+=125;}surface.endScroll();return;}
        xu::InputOptions search;search.leadingIcon=Icon::Search;search.placeholder="Сотрудник, должность или подразделение";search.textStyle=theme.typography(12);surface.input("people-query",{r.x,r.y,r.w-140,34},view().query,[this](std::string value){view().query=std::move(value);rebuild();},search);button(peopleStatus=="all"?"Все статусы":statusName(peopleStatus),{r.right()-128,r.y,128,34},[this]{openModal("people-filter");rebuild();},Icon::ChevronDown);
        std::vector<xu::TableRow> rows;
        for(const auto& p:snapshot.people){if((peopleStatus!="all"&&p.status!=peopleStatus)||!org(p)||!matches(p.name+" "+p.title+" "+departmentName(p.departmentId),view().query))continue;if(key.starts_with("department:")&&p.departmentId!=key.substr(11))continue;
            xu::TableCell name;name.text=p.name;name.secondary=p.title;name.avatar=p.initials;
            xu::TableCell department;department.text=departmentName(p.departmentId);for(const auto& o:snapshot.organizations)if(o.id==p.organizationId)department.secondary=o.name;
            xu::TableCell status;status.text=statusName(p.status);status.kind=xu::CellKind::Status;status.tone=statusTone(p.status);
            xu::TableCell role;role.text=em::roleName(p.role);xu::TableCell schedule;schedule.text=p.schedule;xu::TableCell action;action.kind=xu::CellKind::Action;action.icon=Icon::ChevronRight;action.onActivate=[this,id=p.id]{views[3].selected=id;views[3].tab="overview";rebuild();};
            rows.push_back({p.id,{name,department,status,role,schedule,action}});
        }
        xu::TableOptions options;options.rowHeight=compact?47:62;options.singleClickActivate=false;options.onActivate=[this](std::string_view id){views[3].selected=std::string(id);views[3].tab="overview";rebuild();};
        surface.table("people-list",{r.x,r.y+57,r.w,std::max(80.f,r.h-57)},{{"name","СОТРУДНИК",r.w*.30f,210},{"department","ПОДРАЗДЕЛЕНИЕ",r.w*.16f,115},{"status","СТАТУС",r.w*.1f,80},{"role","РОЛЬ",r.w*.25f,140},{"schedule","РАБОЧЕЕ ВРЕМЯ",0,105},{"action","",30,30}},std::move(rows),options);
    }

    void voicePanel(){
        heading("Голосовой перевод","Дополнительная функция Companion · R02 · реальный аудиоканал");
        auto r=surface.beginScroll("voice-settings",body(),875);ScrollFinish finish{surface};
        const auto& net=voice.state();
        std::string status="Выключен · аудиоустройства освобождены";
        if(net=="starting"||net=="connecting"||net=="reconnecting")status="Подключение к серверу";
        else if(net=="ready"||net=="connected")status="Сервер подключён · ожидается речь";
        else if(net=="disconnected")status="Нет соединения с сервером";
        else if(net=="missing")status="Не найден установленный R02 backend";
        else if(net=="busy")status="Другой Companion уже владеет аудиомодулем";
        else if(net=="launch_error"||net=="backend_error"||net=="failed"||net=="config_error")status="Ошибка запуска или аудиоканала · проверьте R02";
        label(status,{r.x,r.y+4,r.w,26},14,true,net=="ready"||net=="connected"?theme.mint:theme.text);
        label("Piper · без переноса тембра. Вход: Voicemeeter In 5 → VAIO3; выход: AUX → VAIO. 160 мс буфер Windows, пакеты 20 мс.",{r.x,r.y+34,r.w,64},12,false,theme.muted);
        label("Демонстрация: запись реального выхода R02 · 22.12.2026",{r.x,r.y+103,r.w,24},12,true);
        const float pw=std::max(80.f,std::min(210.f,(r.w-24.f)/3.f));
        button("Исходная речь",{r.x,r.y+132,pw,34},[this]{if(!voice.preview(false))say("Исходная запись недоступна");},Icon::Play,false,!voice.running()&&voice.previewAvailable(false));
        button("Переведённая речь",{r.x+pw+8,r.y+132,pw,34},[this]{if(!voice.preview(true))say("Запись перевода недоступна");},Icon::Play,false,!voice.running()&&voice.previewAvailable(true));
        button("Стоп",{r.x+(pw+8)*2,r.y+132,pw,34},[this]{voice.stopPreview();},Icon::Stop);
        Rect rows{r.x,r.y+195,r.w,620};
        auto langName=[](const std::string& code){return code=="ru"?"Русский":code=="uk"?"Українська":"English";};
        auto change=[this](size_t index){
            if(voice.running())return;
            const std::array<std::string,3> languages{"ru","uk","en"};
            auto next=std::find(languages.begin(),languages.end(),voice.languages[index]);
            size_t i=next==languages.end()?0:static_cast<size_t>(next-languages.begin()+1)%languages.size();
            if(languages[i]==voice.languages[index^1])i=(i+1)%languages.size();
            voice.languages[index]=languages[i];rebuild();
        };
        const bool allow=!qa&&!visual&&!uiFaulted;
        setting(rows,0,"Входящая речь",voice.requested(0)?(voice.confirmed(0)?"Перевод включён":"Ожидание подтверждения"):(voice.confirmed(0)?"Остановка…":"Не захватывается"),voice.requested(0)?"Выключить":"Включить",[this]{voice.set(0,!voice.requested(0));rebuild();},allow);
        setting(rows,1,"Язык входящей речи",langName(voice.languages[0]),"Сменить",[change]{change(0);},!voice.running());
        setting(rows,2,"Перевод входящей речи",langName(voice.languages[1]),"Сменить",[change]{change(1);},!voice.running());
        setting(rows,3,"Исходящая речь",voice.requested(1)?(voice.confirmed(1)?"Перевод включён":"Ожидание подтверждения"):(voice.confirmed(1)?"Остановка…":"Не захватывается"),voice.requested(1)?"Выключить":"Включить",[this]{voice.set(1,!voice.requested(1));rebuild();},allow);
        setting(rows,4,"Язык исходящей речи",langName(voice.languages[2]),"Сменить",[change]{change(2);},!voice.running());
        setting(rows,5,"Перевод исходящей речи",langName(voice.languages[3]),"Сменить",[change]{change(3);},!voice.running());
        setting(rows,6,"Остановка всех направлений","Ctrl+Alt+Q · отключение освобождает локальные аудиоустройства","Остановить",[this]{voice.stop();rebuild();},voice.running());
    }

    void system(){
        if(view().context=="voice"){voicePanel();return;}if(view().context!="appearance"){systemLegacy();return;}
        heading("Внешний вид","Тема и плотность вашего рабочего пространства");auto r=body();r=surface.beginScroll("appearance-page",r,650);label("Цветовая тема",{r.x,r.y,r.w,26},13,true);label("Общая палитра ExoUI для всех Companion-приложений.",{r.x,r.y+31,r.w,27},11,false,theme.muted);
        const float cardW=std::min(205.f,(r.w-18)/2);
        xu::themeChoice(surface,"theme-obsidian",{r.x,r.y+80,cardW,150},xu::Appearance::Obsidian,settings.theme!="light",theme,[this]{settings.theme="dark";save();applyTheme();});
        xu::themeChoice(surface,"theme-daylight",{r.x+cardW+18,r.y+80,cardW,150},xu::Appearance::Daylight,settings.theme=="light",theme,[this]{settings.theme="light";save();applyTheme();});
        Rect below{r.x,r.y+260,r.w,390};setting(below,0,"Плотность элементов",compact?"Компактная · строки 47 DIP":"Комфортная · строки 62 DIP",compact?"Комфортная":"Компактная",[this]{compact=!compact;settings.compact=compact;save();applyTheme();});
        setting(below,1,"Анимации",settings.reducedMotion?"Движение уменьшено":"Плавные состояния компонентов",settings.reducedMotion?"Включить":"Уменьшить",[this]{settings.reducedMotion=!settings.reducedMotion;save();applyTheme();});setting(below,2,"Полноэкранный режим","F11 · положение окна восстанавливается",fullscreen?"В окне":"Развернуть",[this]{toggleFullscreen();});setting(below,3,"Масштаб интерфейса",std::to_string(static_cast<int>(dpi))+" DPI · Per-Monitor V2","Сведения",[this]{showText("Масштаб интерфейса","Окно автоматически использует DPI текущего монитора. Компоновка и векторы ExoUI рассчитываются в независимых от DPI единицах.");});surface.endScroll();
    }


    void save(){std::string error;if(!agent.saveSettings(settings,&error)&&!error.empty())banner=error;}

    bool commitSettings(os::Settings candidate){std::string error;if(!agent.saveSettings(candidate,&error)){banner=error.empty()?"Настройки не сохранены":error;rebuild();return false;}settings=std::move(candidate);agent.setPreferences(settings);return true;}

    void feedback(xu::SoundCue cue){graphics.setFeedbackOptions({settings.sound&&!settings.dnd&&!quiet,static_cast<float>(settings.volume)});graphics.playFeedback(cue);}
    void say(std::string value,bool notify=false){banner=std::move(value);if(notify&&!quiet){if(agent.notify("EmergMesh Companion",banner))feedback(xu::SoundCue::Notification);}else feedback(xu::SoundCue::Success);rebuild();}

    em::Result execute(std::string action,std::string id={},std::map<std::string,std::string> data={},std::optional<std::uint64_t> version={}){
        em::Command command{};command.action=std::move(action);command.target=std::move(id);command.input=std::move(data);command.expectedInstanceId=snapshot.instanceId;command.expectedVersion=version;
        command.requestId="native-"+std::to_string(GetCurrentProcessId())+"-"+std::to_string(GetTickCount64())+"-"+std::to_string(++commandNumber);
        auto result=core.execute(command);applySnapshot(result.snapshot);
        if(!result.message.empty())banner=result.message;else if(!result.ok)banner=result.error;
        if(!quiet&&!banner.empty())agent.notify("EmergMesh Companion",banner,result.ok?os::NotificationKind::Info:os::NotificationKind::Error);
        return result;
    }
    bool stopAll(bool announce=true){
        voice.stop();
        if(!isDemo()){disconnectLive(false);if(announce)say("Live отключён: фоновые запросы прекращены, полученные данные скрыты.");return true;}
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
        const bool scrolling=context!="integrations"&&context!="plugins"&&context!="shortcuts";if(scrolling)r=surface.beginScroll("settings-"+context,r,std::max(r.h,context=="general"?660.f:570.f));struct ScrollEnd{xu::Surface& surface;bool active;~ScrollEnd(){if(active)surface.endScroll();}}scrollEnd{surface,scrolling};
        if(context=="general"){
            setting(r,0,"Режим работы",isDemo()?"Демонстрация · синтетическая инфраструктура":snapshot.connected?"Live · R05 только чтение":"Live · сервис не подключён",isDemo()?"Рабочий режим":"Демонстрация",[this]{changeMode();});
            setting(r,1,"Автозапуск Windows",agent.autostartEnabled()?"Включён для текущего пользователя":"Выключен",agent.autostartEnabled()?"Выключить":"Включить",[this]{std::string error;bool enable=!agent.autostartEnabled();if(agent.setAutostart(enable,&error)){settings.autostart=enable;save();say(enable?"Автозапуск включён":"Автозапуск выключен");}else say(error);});
            setting(r,2,"Закрытие окна",settings.minimizeToTray?"Сворачивать в системный трей":"Завершать приложение",settings.minimizeToTray?"Завершение":"В трей",[this]{settings.minimizeToTray=!settings.minimizeToTray;save();rebuild();});
            setting(r,3,"Ширина панели",settings.contextWidthAutomatic?"По разделу · ручное изменение перетаскиванием":std::to_string(settings.contextWidth)+" DIP · сохранённый выбор",settings.contextWidthAutomatic?"Вручную":"Автоматически",[this]{if(settings.contextWidthAutomatic)settings.contextWidth=std::clamp(static_cast<int>(std::lround(layout.context.w)),210,390);settings.contextWidthAutomatic=!settings.contextWidthAutomatic;save();rebuild();});
            setting(r,4,"Закрепить панель",settings.contextPinned?"Остаётся открытой · можно закрыть вручную":"Открывается по выбору раздела",settings.contextPinned?"Выключить":"Включить",[this]{settings.contextPinned=!settings.contextPinned;if(settings.contextPinned)em::requestContextPanelExpansion(settings,narrowContextOpen,true);save();rebuild();});
            setting(r,5,"Автосворачивание",settings.contextAutoCollapse?"Освобождает место при уменьшении окна":"Размер панели ограничивается окном",settings.contextAutoCollapse?"Выключить":"Включить",[this]{settings.contextAutoCollapse=!settings.contextAutoCollapse;narrowContextOpen=false;save();rebuild();});
            setting(r,6,"Локальные настройки",s(agent.profilePath().wstring()),"Открыть папку",[this]{if(!commitSettings(settings))return;const auto result=reinterpret_cast<INT_PTR>(ShellExecuteW(window,L"open",agent.profilePath().c_str(),nullptr,nullptr,SW_SHOW));if(result<=32)say("Windows не удалось открыть папку настроек");});return;
        }
        if(context=="profile"){
            setting(r,0,"Текущий профиль",snapshot.persona.name+(isDemo()?" · "+em::roleName(core.role()):" · профиль сервисом не предоставлен"),"Сменить роль",[this]{roleMenu();},isDemo());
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
            setting(r,2,"Проверка звука","Общий мягкий сигнал ExoUI","Воспроизвести",[this]{graphics.setFeedbackOptions({!quiet,static_cast<float>(settings.volume)});graphics.playFeedback(xu::SoundCue::Success);graphics.setFeedbackOptions({settings.sound&&!settings.dnd&&!quiet,static_cast<float>(settings.volume)});});return;
        }
        if(context=="notifications"){
            setting(r,0,"Системные уведомления",settings.notifications?"Включены · Windows Shell":"Выключены",settings.notifications?"Выключить":"Включить",[this]{settings.notifications=!settings.notifications;save();agent.setPreferences(settings);rebuild();});
            setting(r,1,"Не беспокоить",settings.dnd?"Включено":"Выключено",settings.dnd?"Выключить":"Включить",[this]{settings.dnd=!settings.dnd;save();agent.setPreferences(settings);rebuild();});
            setting(r,2,"Проверка Windows-уведомления","Используется системный трей","Показать",[this]{bool shown=agent.notify("EmergMesh Companion","Нативное уведомление Windows. Проверка настольной оболочки.");say(shown?"Запрос на уведомление передан Windows":"Уведомление отключено настройками или недоступно");});return;
        }
        if(context=="shortcuts"){
            table({"Действие","Сочетание"},{{"1",{"Разделы 1–5","Alt + 1 … Alt + 5"}},{"2",{"Zephyr","Alt + Z"}},{"3",{"Поиск","Ctrl + K"}},{"4",{"Локально прекратить сеансы","Ctrl + Alt + Q"}},{"5",{"Полный экран","F11"}},{"6",{"Переместить фокус","Tab / Shift + Tab / стрелки"}},{"7",{"Активировать элемент","Enter / Space"}},{"8",{"Закрыть панель","Esc"}},{"9",{"Открыть / закрыть контекст","Alt + C"}}},r);return;
        }
        if(context=="security"){
            std::string error;std::optional<os::Credential> credential;if(!settings.endpoint.empty())credential=agent.readCredential(endpointCredentialScope(settings.endpoint),&error);bool present=credential.has_value();
            setting(r,0,"Учётные данные",settings.endpoint.empty()?"Сначала настройте адрес доверенного сервиса":present?"Сохранены для текущего адреса сервиса":"Не заданы для текущего адреса","Сохранить",[this]{credentialDialog();},!settings.endpoint.empty());
            setting(r,1,"Удаление учётных данных","Только запись текущего профиля и адреса сервиса","Удалить",[this]{std::string error;if(agent.eraseCredential(endpointCredentialScope(settings.endpoint),&error)){if(!isDemo())disconnectLive(false);say("Учётные данные удалены, Live отключён локально.");}else say(error);},present);
            setting(r,2,"Согласие на удалённый сеанс","Обязательное для каждого подключения","Остановить все",[this]{stopAll();},stoppableSessions());
            if(!error.empty())label(error,{r.x,r.y+235,r.w,30},12,false,theme.danger);
            label("Пароли и токены не записываются в настройки, диагностические отчёты или журналы. Демонстрационная роль не предоставляет полномочий в Windows.",{r.x,r.y+260,r.w,90},14,false,theme.muted);return;
        }
        if(context=="integrations"){
            r=surface.beginScroll("live-settings",r,650);ScrollFinish finish{surface};
            setting(r,0,"Адрес R05 gateway",settings.endpoint.empty()?"Не настроен":settings.endpoint,"Изменить",[this]{Prompt p;p.a=w(settings.endpoint);if(p.run(window,L"Адрес R05",L"HTTPS URL; HTTP только для изолированного loopback-стенда")){auto candidate=settings;candidate.endpoint=s(p.a);if(commitSettings(std::move(candidate))){if(!isDemo())disconnectLive(false);say("Адрес сохранён. Для нового адреса сохраните свой токен и войдите.");}}});
            setting(r,1,"Токен текущего источника","Windows Credential Manager · не сохраняется в файлах","Сохранить токен",[this]{credentialDialog();},!settings.endpoint.empty());
            setting(r,2,"R05 workspace.list",snapshot.connected?"Подтверждённый ответ сервиса · только чтение":liveRequested?"Ожидание ответа":"Отключён",liveRequested?"Отключить":"Войти",[this]{if(liveRequested)disconnectLive();else connectLive();},!settings.endpoint.empty());
            label("Опубликованный R05 предоставляет реестр рабочих пространств и желаемое состояние. Реестр устройств, наблюдаемая телеметрия, организации и профили пользователей пока не предоставлены.",{r.x,r.y+294,r.w,105},13,false,theme.muted);
            label("Новый HTTP-адаптер испытывается на изолированном стенде с существующим gateway. TLS-проверка обязательна для HTTPS; перенаправления, фоновые учётные данные и команды изменения запрещены.",{r.x,r.y+421,r.w,105},12,false,theme.muted);return;
        }
        if(context=="plugins"){
            table({"Компонент","Версия","Состояние"},{{"1",{"Companion UI","0.6.0","Встроен"}},{"2",{"ExoUI","0.2.0","Встроен"}},{"3",{"Zephyr","0.6.0","Встроен"}},{"4",{"Demo transport","0.6.0","Изолированный деморежим"}},{"5",{"R05 Live transport","workspace.list v1","Только чтение; сохранённая авторизация"}},{"6",{"Голосовой перевод","R02 · тест","Управление в разделе Система → Голосовой перевод"}}},r);return;
        }
        if(context=="updates"){
            setting(r,0,"Установленная версия","0.6.0 · Windows x64 native","Проверить",[this]{say("Автоматический канал обновлений пока не настроен. Текущая версия: 0.6.0.");});label("Сборки выпускаются в репозитории EmergMesh. Приложение не загружает и не исполняет обновления без настроенного доверенного канала.",{r.x,r.y+118,r.w,90},15,false,theme.muted);return;
        }
        if(context=="diagnostics"){
            std::vector<TableRow> rows={{"1",{"Версия","0.6.0"}},{"2",{"Рендерер","ExoUI · Direct3D11 · Direct2D · DirectWrite"}},{"3",{"DPI",std::to_string(static_cast<int>(dpi))}},{"4",{"Режим",em::modeName(core.mode())}},{"5",{"Доступные устройства",std::to_string(snapshot.devices.size())}},{"6",{"Активные сеансы",std::to_string(activeSessions())}},{"7",{"Ревизия модели",std::to_string(snapshot.revision)}},{"8",{"Системный трей",agent.trayVisible()?"Доступен":"Недоступен"}}};table({"Параметр","Значение"},rows,{r.x,r.y,r.w,r.h-50});button("Сохранить отчёт",{r.x,r.bottom()-38,190,34},[this]{exportReport();},Icon::Download);return;
        }
        if(context=="zephyr"){
            setting(r,0,"Универсальная панель","Общие тема, звук, подключения и сеансы","Открыть Zephyr",[this]{if(!zephyr)toggleZephyr();});setting(r,1,"Тема и звук","Один источник настроек для всей оболочки","Оформление",[this]{selectContext("appearance");});return;
        }
        glyph(Icon::Mesh,{r.x+8,r.y+8,78,78},theme.accent);label("EmergMesh Companion",{r.x+110,r.y+12,r.w-120,40},26,true);label("0.6.0 · Native Windows x64",{r.x+110,r.y+62,r.w-120,28},15,false,theme.muted);label("Нативная оболочка экосистемы\nC++20 · Win32 · Direct2D / DirectWrite\nОбщая библиотека ExoUI · GPL-2.0-only\nВизуальный эталон: EmergMesh Companion 0.5.0\nРепозиторий: github.com/Garyu-tt/EmergMesh",{r.x+8,r.y+132,r.w-16,190},16);button("Исходники",{r.x+8,r.y+345,150,36},[this]{ShellExecuteW(window,L"open",L"https://github.com/Garyu-tt/EmergMesh",nullptr,nullptr,SW_SHOW);},Icon::Globe);
    }

    void changeMode(){stopAll();auto next=isDemo()?em::Mode::Live:em::Mode::Demo;liveRequested=false;core.setMode(next);applySnapshot(core.snapshot(),true);settings.mode=next==em::Mode::Demo?"demo":"live";organizationFilter.clear();for(auto& v:views){v.selected.clear();v.query.clear();}focus.select(0);narrowContextOpen=false;save();say(next==em::Mode::Live?"Live: настройте R05 в разделе «Система → Интеграции»":"Открыта изолированная демонстрационная модель");}

    void credentialDialog(bool connectAfterSave=false){
        if(settings.endpoint.empty()){say("Сначала укажите адрес доверенного сервиса");return;}
        const auto scope=endpointCredentialScope(settings.endpoint);
        xu::DialogOptions options;options.title="Вход в рабочее пространство";options.appearance=theme;options.feedback=Prompt::feedbackOptions;
        options.acceptLabel=connectAfterSave?"Сохранить и войти":"Сохранить токен";options.cancelLabel="Отмена";
        options.fields.push_back({"Доверенный источник",settings.endpoint,{},false,false,true});
        options.fields.push_back({"Токен доступа",{},"Сохраняется в защищённом хранилище Windows",true,false,false});
        auto result=xu::showDialog(window,std::move(options));
        struct WipeValues{std::vector<std::string>& values;~WipeValues(){for(auto& value:values)if(!value.empty())SecureZeroMemory(value.data(),value.size());}}wipe{result.values};
        if(!result.accepted||result.values.size()!=2)return;
        const auto& token=result.values[1];std::string error;
        const bool ok=agent.writeCredential(scope,"",std::span<const std::uint8_t>(reinterpret_cast<const std::uint8_t*>(token.data()),token.size()),&error);
        if(!ok){say(error);return;}
        // A replacement token may identify another principal. Hide the old
        // scope immediately, including when this dialog was opened in Settings.
        if(liveRequested)disconnectLive(false);
        if(connectAfterSave)connectLive(false);
        else say("Токен текущего источника сохранён в Windows Credential Manager");
    }


    void exportReport(){
        const auto rows=tableRows;const auto columns=tableColumns;
        wchar_t filename[MAX_PATH]=L"EmergMesh-report.csv";OPENFILENAMEW dialog{};dialog.lStructSize=sizeof(dialog);dialog.hwndOwner=window;dialog.lpstrFilter=L"CSV\0*.csv\0\0";dialog.lpstrFile=filename;dialog.nMaxFile=MAX_PATH;dialog.Flags=OFN_OVERWRITEPROMPT|OFN_PATHMUSTEXIST;dialog.lpstrDefExt=L"csv";if(!GetSaveFileNameW(&dialog))return;
        std::ofstream out(std::filesystem::path(filename),std::ios::binary);out<<"\xEF\xBB\xBF";
        auto field=[](std::string value){const auto first=value.find_first_not_of(" \t\r\n");if(first!=std::string::npos&&std::string_view("=+-@").find(value[first])!=std::string_view::npos)value.insert(0,"'");std::string escaped="\"";for(char c:value){escaped+=c;if(c=='\"')escaped+='\"';}return escaped+"\"";};
        auto row=[&](const std::vector<std::string>& values){bool first=true;for(const auto& value:values){if(!first)out<<',';out<<field(value);first=false;}out<<"\r\n";};row(columns);for(const auto& item:rows)row(item.cells);out.flush();out.close();say(out.good()?"Отчёт сохранён. Учётные данные не включены.":"Не удалось полностью сохранить отчёт");
    }

    void zephyrPanel(){
        auto r=layout.zephyr;shape({0,layout.top.bottom(),layout.width,layout.height-layout.top.h-layout.status.h},Color::rgb(0,.333f*zephyrMotion.progress()));surface.beginLayer(zephyrMotion.progress(),zephyrMotion.offset(),zephyr);surface.pushScope("zephyr");shape(r,theme.chrome);line(r.x,r.y,r.x,r.bottom(),theme.border);
        const float x=r.x+24;float width=r.w-48;glyph(Icon::Wind,{x,r.y+28,29,29},theme.mint);label("Zephyr",{x+42,r.y+21,width-84,32},20);label("Ваше системное пространство",{x+42,r.y+53,width-48,22},10,false,theme.muted);
        xu::ButtonOptions close;close.style=xu::ButtonStyle::Icon;close.icon=Icon::Close;surface.button("zephyr-close",{r.right()-50,r.y+28,28,30},"Закрыть Zephyr",[this]{toggleZephyr();},close);
        shape({x,r.y+94,4,4},isDemo()?theme.mint:theme.warning,false,2);label(isDemo()?"Демо-сервис доступен":snapshot.connected?"R05 · только чтение":"Сервис не подключён",{x+10,r.y+86,width-65,25},10,false,theme.mint);mono(isDemo()?"ДЕМО":"LIVE",{r.right()-64,r.y+87,40,22},9);line(x,r.y+124,r.right()-24,r.y+124,theme.border);
        width=surface.beginScroll("zephyr-scroll",{x,r.y+142,width,std::max(40.f,r.h-230)},1050).w;
        const float y=r.y+142,half=width/2;
        auto quick=[&](std::string id,std::string title,std::string secondary,Icon icon,bool selected,Rect rect,std::function<void()> action){xu::ButtonOptions options;options.style=xu::ButtonStyle::QuickToggle;options.icon=icon;options.selected=selected;options.secondary=secondary;surface.button(id,rect,title,std::move(action),options);};
        quick("zephyr-theme","Тема",settings.theme=="light"?"Daylight":"Obsidian",settings.theme=="light"?Icon::Sun:Icon::Moon,settings.theme!="light",{x,y,half,70},[this]{settings.theme=settings.theme=="light"?"dark":"light";save();applyTheme();});
        quick("zephyr-vpn","VPN",isDemo()?(vpn?"Демо · включён":"Демо · выключен"):"Нет реального API",Icon::Shield,isDemo()&&vpn,{x+half,y,half,70},[this]{if(isDemo()){vpn=!vpn;rebuild();}else say("Реальный VPN-транспорт ещё не подключён");});
        quick("zephyr-sound","Звуки",settings.sound?"Включены":"Выключены",settings.sound?Icon::Volume:Icon::Mute,settings.sound,{x,y+70,half,70},[this]{settings.sound=!settings.sound;save();agent.setPreferences(settings);rebuild();});
        quick("zephyr-dnd","Не беспокоить",settings.dnd?"Включено":"Выключено",Icon::Moon,settings.dnd,{x+half,y+70,half,70},[this]{settings.dnd=!settings.dnd;save();agent.setPreferences(settings);rebuild();});
        glyph(Icon::Volume,{x,y+174,18,18});surface.slider("zephyr-volume",{x+34,y+174,width-82,18},static_cast<float>(settings.volume),[this](float value){settings.volume=std::round(value*100)/100;save();agent.setPreferences(settings);rebuild();});mono(std::to_string(static_cast<int>(settings.volume*100))+"%",{x+width-36,y+174,36,21},10,theme.text);
        float current=y+223;line(x,current,x+width,current,theme.border);label("Подключения",{x,current+20,width-88,26},12);subtle("zephyr-network","Открыть",{x+width-80,current+14,80,30},[this]{zephyr=false;selectSection(2);});glyph(Icon::Network,{x,current+63,22,22},theme.mint);label("EmergMesh",{x+34,current+55,width-115,26},12);label(isDemo()?std::to_string(snapshot.connections.size())+" видимых соединений · демо":"Наблюдаемая сеть не предоставлена",{x+34,current+82,width-40,20},9,false,theme.muted);surface.badge({x+width-70,current+64,70,24},isDemo()?"В сети":snapshot.connected?"R05":"Отключён",isDemo()||snapshot.connected?xu::Tone::Success:xu::Tone::Neutral);
        current+=110;line(x,current,x+width,current,theme.border);label("Удалённые сеансы",{x,current+20,width-55,26},12);mono(isDemo()?std::to_string(activeSessions()):"—",{x+width-30,current+23,30,22},10);current+=58;
        bool any=false;for(const auto& session:snapshot.sessions)if((session.status=="active"||session.status=="pending")&&!locallyRevoked(session.id)){any=true;std::string name=session.deviceId;for(const auto& d:snapshot.devices)if(d.id==session.deviceId)name=d.name;glyph(Icon::Remote,{x,current+6,25,25});label(name,{x+38,current,width-78,26},11);label(statusName(session.status),{x+38,current+27,width-78,22},10,false,theme.mint);if(contains(session.allowedActions,"session.stop"))subtle("stop-session-"+session.id,"",{x+width-29,current+3,28,28},[this,id=session.deviceId]{stopDevice(id);},Icon::Stop);current+=68;}
        if(!any){glyph(Icon::Monitor,{x,current+4,26,26});label(isDemo()?"Активных сеансов нет":"Источник сеансов не подключён",{x+38,current,width-42,24},10,false,theme.muted);xu::ButtonOptions link;link.style=xu::ButtonStyle::Link;link.textAlign=xu::Align::Start;link.textSize=10;link.textWeight=400;surface.button("zephyr-devices",{x+28,current+20,width-28,28},"Выбрать рабочее место",[this]{zephyr=false;selectSection(1);},link);current+=62;}
        else{subtle("zephyr-stop-all","Прекратить все сеансы",{x,current,width,32},[this]{stopAll();},Icon::Stop);current+=44;}
        line(x,current,x+width,current,theme.border);label("Уведомления",{x,current+22,width-40,26},12);subtle("zephyr-read-all","",{x+width-30,current+15,30,30},[this]{for(const auto& n:snapshot.notifications)readNotifications.insert(n.id);rebuild();},Icon::CheckAll);notificationList({x,current+57,width,600},6,"zephyr-");surface.endScroll();width=r.w-48;
        shape({r.x,r.bottom()-88,r.w,88},theme.chrome);line(x,r.bottom()-88,r.right()-24,r.bottom()-88,theme.border);subtle("zephyr-settings","Системные настройки",{x,r.bottom()-72,width,36},[this]{zephyr=false;selectSection(4);},Icon::Sliders);label("Общие настройки экосистемы",{x+std::max(0.f,(width-180)/2),r.bottom()-32,190,20},9,false,theme.muted);surface.popScope();surface.endLayer();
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
    void organizationMenu(){if(!isDemo()){say("Контракт организаций ещё не предоставлен сервисом R05.");return;}openModal("organizations");rebuild();surface.setFocus("modal-close");}
    void notificationsMenu(){if(!zephyr)toggleZephyr();surface.setScrollOffset("zephyr-scroll",440);rebuild();}
    void showText(const std::string& title,const std::string& body){xu::DialogOptions options;options.title=title;options.appearance=theme;options.feedback=Prompt::feedbackOptions;options.acceptLabel="Готово";options.cancelLabel="Закрыть";options.fields.push_back({"",body,{},false,true,true});(void)xu::showDialog(window,std::move(options));}
    void modalPanel(const std::string& displayedModal){
        if(displayedModal.empty())return;surface.rect({0,0,layout.width,layout.height},Color::rgb(0,.45f*modalMotion.progress()));surface.beginLayer(modalMotion.progress(),modalMotion.offset(),!modal.empty());surface.pushScope("modal");const float width=std::min(550.f,layout.width-32),height=std::min(displayedModal=="roles"?530.f:540.f,layout.height-70);Rect r{(layout.width-width)/2,(layout.height-height)/2,width,height};surface.rect(r,theme.chrome,5);surface.outline(r,theme.border,1,5);
        const auto title=displayedModal=="roles"?"Демонстрационная роль":displayedModal=="organizations"?"Рабочее пространство":displayedModal=="diagnostics"?"Узел для диагностики":displayedModal=="people-filter"?"Состояние сотрудников":displayedModal=="topology-groups"?"Группировка топологии":"Командный поиск";
        label(title,{r.x+24,r.y+22,r.w-80,32},20,true);xu::ButtonOptions close;close.style=xu::ButtonStyle::Icon;close.icon=Icon::Close;surface.button("modal-close",{r.right()-50,r.y+21,28,30},"Закрыть",[this]{modal.clear();rebuild();surface.setFocus(modalReturnFocus);},close);
        if(displayedModal=="roles"){label("Одно приложение — разные области доступа.",{r.x+24,r.y+63,r.w-48,26},12,false,theme.muted);float y=r.y+108;for(int i=0;i<4;i++){const auto role=static_cast<em::Role>(i);std::string name,scope;for(const auto& p:snapshot.personas)if(p.role==role){name=p.name;scope=p.scopeLabel;break;}xu::ButtonOptions options;options.style=xu::ButtonStyle::Context;options.icon=Icon::User;options.secondary=name+" · "+scope;options.selected=role==core.role();surface.button("role-"+std::to_string(i),{r.x+20,y,r.w-40,73},em::roleName(role),[this,role]{changeRole(role);},options);y+=78;}label("Демонстрационная роль не предоставляет полномочий в Windows.",{r.x+24,r.bottom()-56,r.w-48,40},11,false,theme.muted);}
        else if(displayedModal=="organizations"){float y=r.y+82;subtle("org-all","Все организации",{r.x+24,y,r.w-48,42},[this]{organizationFilter.clear();modal.clear();rebuild();},Icon::Organization);y+=53;for(const auto& o:snapshot.organizations){subtle("org-"+o.id,o.name,{r.x+24,y,r.w-48,42},[this,id=o.id]{organizationFilter=id;modal.clear();for(auto& v:views)v.selected.clear();rebuild();},Icon::Organization);y+=53;}}
        else if(displayedModal=="topology-groups"){float y=r.y+82;for(const auto& [id,title]:std::vector<std::pair<std::string,std::string>>{{"","Без группировки"},{"organization","По организациям"},{"department","По подразделениям"},{"site","По площадкам"},{"subnet","По подсетям"}}){xu::ButtonOptions option;option.selected=topologyView.graph().grouping()==id;option.style=xu::ButtonStyle::Context;option.icon=Icon::Folder;surface.button("topology-group-"+id,{r.x+24,y,r.w-48,48},title,[this,id]{topologyView.graph().setGrouping(id);topologyView.graph().fit();saveTopology();modal.clear();rebuild();},option);y+=55;}label(isDemo()?"Подсети демонстрации сгруппированы по сегментам /24.":"Подсеть определяется только сообщённым сервисом CIDR.",{r.x+24,r.bottom()-70,r.w-48,45},11,false,theme.muted);}
        else if(displayedModal=="people-filter"){float y=r.y+80;for(const std::string status:{"all","online","busy","away","offline"}){xu::ButtonOptions option;option.selected=peopleStatus==status;option.style=xu::ButtonStyle::Context;surface.button("people-status-"+status,{r.x+24,y,r.w-48,43},status=="all"?"Все статусы":statusName(status),[this,status]{peopleStatus=status;modal.clear();rebuild();},option);y+=49;}}
        else{const bool diagnostics=displayedModal=="diagnostics";xu::InputOptions search;search.leadingIcon=Icon::Search;search.placeholder=diagnostics?"Найти доступный узел":"Раздел, устройство или сотрудник";search.textStyle=theme.typography(13);surface.input("command-query",{r.x+24,r.y+78,r.w-48,36},commandQuery,[this](std::string value){commandQuery=std::move(value);rebuild();},search);const auto resultArea=surface.beginScroll("command-results",{r.x+18,r.y+131,r.w-36,r.h-150},1200);r.w=resultArea.w+36;float y=r.y+131;
            if(!diagnostics)for(size_t i=0;i<5;i++)if(matches(RootNames[i],commandQuery)){subtle("command-section-"+std::to_string(i),RootNames[i],{r.x+24,y,r.w-48,38},[this,i]{modal.clear();selectSection(i);},RootIcons[i]);y+=41;}
            for(const auto& d:snapshot.devices)if(org(d)&&matches(d.name+" "+d.platform,commandQuery)&&(!diagnostics||(core.can("network.diagnose",d.id)&&d.status!="offline"))){subtle("command-device-"+d.id,d.name,{r.x+24,y,r.w-48,40},[this,id=d.id,diagnostics]{modal.clear();if(diagnostics)diagnoseNetwork(id);else selectDevice(id);},deviceIcon(d.kind));y+=42;}
            surface.endScroll();}
        surface.popScope();surface.endLayer();
    }
    void topBar(){
        const float width=layout.width-114;xu::windowControls(surface,{layout.width-111,7,108,34},fullscreen||IsZoomed(window)!=FALSE,[this]{ShowWindow(window,SW_MINIMIZE);},[this]{if(fullscreen)toggleFullscreen();else ShowWindow(window,IsZoomed(window)?SW_RESTORE:SW_MAXIMIZE);},[this]{PostMessageW(window,WM_CLOSE,0,0);},{"Свернуть","Развернуть","Восстановить","Закрыть"});line(width+2,15,width+2,33,theme.border);glyph(Icon::Mesh,{24,12,24,24},theme.accent);label("EmergMesh",{57,13,87,25},14,true);if(width>900)label("Companion",{142,17,75,20},10,false,theme.muted);
        if(width>1080){line(220,15,220,34,theme.border);std::string title=isDemo()?"Все организации":"Организации · нет API";for(const auto& o:snapshot.organizations)if(o.id==organizationFilter)title=o.name;subtle("top-organization",title,{235,7,210,34},[this]{organizationMenu();},Icon::Organization);}
        xu::ButtonOptions option;option.style=xu::ButtonStyle::Icon;option.icon=Icon::Wind;option.selected=zephyr;surface.button("top-zephyr",{width-47,7,32,34},"Zephyr",[this]{toggleZephyr();},option);option.selected=false;line(width-61,15,width-61,33,theme.border);
        if(width>780){xu::ButtonOptions role;role.style=xu::ButtonStyle::Subtle;role.icon=Icon::User;role.enabled=isDemo();role.textSize=11;surface.button("top-role",{width-238,7,171,34},isDemo()?(core.role()==em::Role::Admin?"Администратор":em::roleName(core.role())):"R05 · только чтение",[this]{roleMenu();},role);}
        else{auto role=option;role.icon=Icon::User;role.enabled=isDemo();surface.button("top-role",{width-90,7,34,34},isDemo()?"Профиль":"R05 · только чтение",[this]{roleMenu();},role);}
        const float right=width>780?width-244:width-100;
        option.icon=Icon::Bell;surface.button("top-notifications",{right-40,7,34,34},"Уведомления",[this]{notificationsMenu();},option);int unread=0;for(const auto& n:snapshot.notifications)if(!readNotifications.contains(n.id))++unread;if(unread){shape({right-17,7,13,13},theme.accent,false,7);auto style=theme.typography(8,600);style.color=theme.chrome;style.align=xu::Align::Center;surface.text({right-17,7,13,13},std::to_string(unread),style);}
        option.icon=Icon::Search;surface.button("top-search",{right-80,7,34,34},"Командный поиск",[this]{openModal("search");commandQuery.clear();rebuild();surface.setFocus("command-query");},option);
        if(width>1050){subtle("top-vpn",isDemo()?"VPN · демо":"VPN · нет API",{right-192,7,105,34},[this]{if(isDemo()){vpn=!vpn;rebuild();}else say("Реальный VPN-транспорт ещё не подключён");},Icon::Shield);subtle("top-sessions",activeSessions()?std::to_string(activeSessions())+" сеансов":"Нет сеансов",{right-313,7,118,34},[this]{notificationsMenu();surface.setScrollOffset("zephyr-scroll",300);rebuild();},Icon::Remote);shape({right-402,22,4,4},isDemo()?theme.mint:theme.warning,false,2);label(isDemo()?"Демо-сервис":snapshot.connected?"R05 · чтение":"Нет сервиса",{right-392,16,90,22},10,false,theme.muted);}
    }
    void rebuild(){
        if(!initialized||!window||!IsWindow(window)||building||exitRequested)return;
        // All navigation paths (including roles, Live mode and device inspector)
        // leave graph fullscreen consistently and restore the preceding window.
        if(topologyFullscreen&&(!isDemo()||focus.active!=2||(view().context!="topology"&&view().context!="overview"))){cancelGraphGesture();topologyFullscreen=false;if(!topologyWasFullscreen&&fullscreen){toggleFullscreen();return;}}
        building=true;struct Guard{bool& flag;~Guard(){flag=false;}}guard{building};
        RECT client{};GetClientRect(window,&client);const float dipWidth=client.right*96.f/dpi;
        const bool reduced=settings.reducedMotion||((qa||visual)&&!visualMotionProbe);
        const auto panel=em::contextPanelOptions(settings,focus.active,view().context,!view().selected.empty(),topologyFullscreen,dipWidth,narrowContextOpen);
        const auto resolved=xu::computeAdaptiveShellLayout(static_cast<float>(client.right),static_cast<float>(client.bottom),dpi,panel.widths,panel.policy,contextResolved.automaticallyCollapsed);
        if(contextMotion.interactive()&&!resolved.contextVisible&&!modalMotion.visible()&&!zephyrMotion.visible()&&contextHasFocus())contextRestoreFocusPending=true;
        contextResolved=resolved;const bool contextWanted=contextResolved.contextVisible;
        contextMotion.retarget(contextResolved,reduced||topologyFullscreen||dragging);
        const auto reveal=contextMotion.frame();layout=reveal.layout;
        const float contextOpacity=layout.context.w>0?std::clamp(reveal.clip.w/layout.context.w,0.f,1.f):0.f;
        if(topologyFullscreen){layout.workspace={0,layout.top.bottom(),layout.width,layout.height-layout.top.h-layout.status.h};layout.context={};layout.rail={};layout.navigation.fill({});layout.contextOverlay=false;}
        theme=xu::theme(settings.theme=="light"?xu::Appearance::Daylight:xu::Appearance::Obsidian);theme.compact=compact;theme.reducedMotion=settings.reducedMotion;Prompt::appearance=theme;Prompt::feedbackOptions={settings.sound&&!settings.dnd&&!quiet,static_cast<float>(settings.volume)};graphHit={};
        const auto route=std::to_string(focus.active)+":"+view().context+":"+view().selected+":"+view().tab+":"+snapshot.instanceId+":"+snapshot.persona.id;
        if(route!=renderedRoute){cancelGraphGesture();if(renderedRoute.empty())pageMotion.setVisible(true,true);else pageMotion.restart(reduced);renderedRoute=route;}
        if(reduced)pageMotion.finish();
        zephyrMotion.setVisible(zephyr,reduced);modalMotion.setVisible(!modal.empty(),reduced);if(!modal.empty())renderedModal=modal;
        if(layout.context.w>0)rememberedContext=layout.context;
        rememberedContextOverlay=!topologyFullscreen&&reveal.layout.contextOverlay;
        if(!modal.empty()||zephyr||(contextMotion.visible()&&rememberedContextOverlay))cancelGraphGesture();
        surface.setFeedbackHandler([this](xu::SoundCue cue){feedback(cue);});surface.setBackHandler([this]{if((modalMotion.visible()&&modal.empty())||(zephyrMotion.visible()&&!zephyr))return;goBack();});
        surface.begin(theme);actions.clear();buttons.clear();nextId=2000;searchUsed=inputUsed=false;buildingContext=buildingPanel=false;
        surface.rect({0,0,layout.width,layout.height},theme.base);shape(layout.top,theme.chrome);shape(layout.status,theme.chrome);line(0,layout.top.bottom(),layout.width,layout.top.bottom(),theme.border);
        if(!topologyFullscreen){shape(layout.rail,theme.chrome);line(layout.rail.right(),layout.top.bottom(),layout.rail.right(),layout.status.y,theme.border);for(size_t i=0;i<5;i++)button(static_cast<int>(100+i),RootNames[i],layout.navigation[i],[this,i]{selectSection(i);},RootIcons[i],i==focus.active,true);}
        auto drawContext=[&]{const auto saved=layout.context;layout.context=rememberedContext;surface.pushClip(reveal.clip);surface.beginLayer(contextOpacity,reveal.offset,contextMotion.interactive());context();surface.endLayer();surface.popClip();layout.context=saved;};
        if(contextMotion.visible()&&!rememberedContextOverlay)drawContext();
        surface.pushClip(layout.workspace);surface.beginLayer(pageMotion.progress(),pageMotion.offset(),pageMotion.progress()>.05f);if(focus.active==0)home();else if(focus.active==1)devices();else if(focus.active==2)network();else if(focus.active==3)organization();else system();surface.endLayer();surface.popClip();
        if(!topologyFullscreen&&focus.active>0&&!contextWanted&&!contextMotion.visible()){xu::ButtonOptions option;option.style=xu::ButtonStyle::Icon;option.icon=Icon::PanelOpen;surface.button("open-context",{layout.workspace.x+3,layout.workspace.y+4,27,25},"Показать контекст",[this]{requestContextExpansion(true);},option);}
        if(rememberedContextOverlay&&contextMotion.visible()){shape({layout.rail.right(),layout.top.bottom(),layout.width-layout.rail.w,layout.height-layout.top.h-layout.status.h},Color::rgb(0,.33f*contextOpacity));drawContext();}
        topBar();line(0,layout.status.y,layout.width,layout.status.y,theme.border);glyph(Icon::Mesh,{14,layout.status.y+8,11,11});mono("EMERGMESH",{32,layout.status.y+6,73,17},8);label(banner.empty()?(isDemo()?"Синтетические данные · реальные устройства не подключены":snapshot.message):banner,{105,layout.status.y+7,std::max(100.f,layout.width-400),19},8,false,theme.muted);mono("0.6.0 · ExoUI",{layout.width-118,layout.status.y+6,108,18},8);
        if(zephyrMotion.visible())zephyrPanel();if(modalMotion.visible())modalPanel(renderedModal);surface.setFocusScope(modalMotion.visible()?"modal":zephyrMotion.visible()?"zephyr":rememberedContextOverlay&&contextMotion.visible()?"context":"");surface.end();
        if(!modalMotion.visible()&&!zephyrMotion.visible()){
            if(contextOpenFocusPending&&contextMotion.interactive()&&!contextMotion.active()&&surface.setFocus("search-"+std::to_string(focus.active)))contextOpenFocusPending=false;
            if(contextRestoreFocusPending&&!contextMotion.visible()){
                if(!surface.setFocus(contextOpenerFocus)&&!surface.setFocus("open-context"))surface.setFocus("nav-"+std::to_string(focus.active));
                contextRestoreFocusPending=false;contextOpenerFocus.clear();
            }
        }
        chromeControls.clear();for(const auto& item:surface.accessibility())if(item.bounds.y<48&&item.bounds.bottom()<=48)chromeControls.push_back(item.bounds);graphics.synchronizeInput(surface);
        if(animationsActive()&&!motionTimerRunning){lastMotionTick=std::chrono::steady_clock::now();SetTimer(window,MotionTimer,16,nullptr);motionTimerRunning=true;}
        else if(!animationsActive()&&motionTimerRunning){KillTimer(window,MotionTimer);motionTimerRunning=false;}
        InvalidateRect(window,nullptr,FALSE);
    }


    bool animationsActive() const{return surface.animationsActive()||pageMotion.active()||zephyrMotion.active()||contextMotion.active()||modalMotion.active();}
    void animate(){
        const auto now=std::chrono::steady_clock::now();const auto dt=std::clamp(std::chrono::duration<float>(now-lastMotionTick).count(),0.f,.1f);lastMotionTick=now;
        const bool modalWas=modalMotion.visible(),zephyrWas=zephyrMotion.visible();
        bool changed=surface.tick(dt);changed=pageMotion.tick(dt,settings.reducedMotion)||changed;changed=zephyrMotion.tick(dt,settings.reducedMotion)||changed;changed=contextMotion.tick(dt,settings.reducedMotion)||changed;changed=modalMotion.tick(dt,settings.reducedMotion)||changed;
        if(changed)rebuild();
        if(modalWas&&!modalMotion.visible())surface.setFocus(modalReturnFocus);else if(zephyrWas&&!zephyrMotion.visible())surface.setFocus(zephyrReturnFocus);
        if(!animationsActive()){KillTimer(window,MotionTimer);motionTimerRunning=false;}
    }

    bool key(MSG& message){
        if(message.message!=WM_KEYDOWN&&message.message!=WM_SYSKEYDOWN)return false;
        const bool ctrl=GetKeyState(VK_CONTROL)<0,alt=GetKeyState(VK_MENU)<0||(message.message==WM_SYSKEYDOWN&&(static_cast<std::uintptr_t>(message.lParam)&(std::uintptr_t{1}<<29))!=0);
        if((modalMotion.visible()&&modal.empty())||(zephyrMotion.visible()&&!zephyr))return true;
        const bool contextShortcut=alt&&!ctrl&&message.wParam=='C';
        if(contextShortcut&&surface.caret().composing)return false; // Leave IME/AltGr text entry to the host.
        const bool repeat=(static_cast<std::uintptr_t>(message.lParam)&(std::uintptr_t{1}<<30))!=0;if(repeat&&((alt&&((message.wParam>='1'&&message.wParam<='5')||message.wParam=='Z'))||contextShortcut||(ctrl&&message.wParam=='K')||(ctrl&&alt&&message.wParam=='Q')||message.wParam==VK_F11||message.wParam==VK_ESCAPE))return true;
        if(topologyView.graph().gestureActive()&&(message.wParam==VK_TAB||message.wParam==VK_LEFT||message.wParam==VK_RIGHT||message.wParam==VK_UP||message.wParam==VK_DOWN||message.wParam==VK_RETURN||message.wParam==VK_SPACE))cancelGraphGesture();
        if(alt&&message.wParam>='1'&&message.wParam<='5'&&modal.empty()&&!zephyr){selectSection(message.wParam-'1');return true;}
        if(alt&&message.wParam=='Z'){toggleZephyr();return true;}
        if(contextShortcut&&modal.empty()&&!zephyr){if(focus.active>0&&!topologyFullscreen)requestContextExpansion(!contextResolved.contextVisible);return true;}
        if(ctrl&&message.wParam=='K'){openModal("search");commandQuery.clear();rebuild();surface.setFocus("command-query");return true;}
        if(ctrl&&alt&&message.wParam=='Q'){stopAll();return true;}
        if(message.wParam==VK_F11){if(topologyFullscreen)toggleTopologyFullscreen();else toggleFullscreen();return true;}
        if(message.wParam==VK_ESCAPE){if(surface.caret().composing)return false;goBack();return true;}return false;
    }
    void goBack(){
        if(topologyView.graph().gestureActive()){cancelGraphGesture();rebuild();return;}
        if(!modal.empty()){modal.clear();rebuild();if(!modalMotion.visible())surface.setFocus(modalReturnFocus);}
        else if(zephyr)toggleZephyr();
        else if(rememberedContextOverlay&&contextMotion.visible()){requestContextExpansion(false);}
        else if(topologyFullscreen)toggleTopologyFullscreen();
        else if(!view().selected.empty()){view().selected.clear();rebuild();}
        else if(fullscreen)toggleFullscreen();
    }

    bool paintFrame(std::string* error=nullptr){
        RECT client{};GetClientRect(window,&client);if(client.right<=0||client.bottom<=0)return false;
        if(!graphics.resize(static_cast<unsigned>(client.right),static_cast<unsigned>(client.bottom),dpi,error))return false;
        graphics.synchronizeInput(surface);const bool painted=graphics.render(surface.render(),error);if(painted&&!benchmarkPath.empty()&&!benchmarkWritten){const auto d=graphics.diagnostics();if(d.lastFramePresented){const auto file=std::filesystem::path(w(benchmarkPath));if(!file.is_absolute()||std::filesystem::exists(file))throw std::runtime_error("Benchmark path must be a new absolute file");const auto temporary=file.wstring()+L".pending";std::ofstream output(std::filesystem::path(temporary),std::ios::binary);output<<"{\"schema\":1,\"pid\":"<<GetCurrentProcessId()<<",\"startup_ms\":"<<std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-started).count()<<",\"startup_definition\":\"Application construction to first successful Present; excludes OS loader\",\"first_frame_presented\":true,\"client_width_px\":"<<d.pixelWidth<<",\"client_height_px\":"<<d.pixelHeight<<",\"dpi\":"<<d.dpi<<",\"hardware\":"<<(d.hardware?"true":"false")<<",\"software_fallback\":"<<(d.softwareFallback?"true":"false")<<",\"adapter\":\""<<escaped(d.adapter)<<"\",\"renderer\":\""<<escaped(d.renderer)<<"\",\"frame_number\":"<<d.frameNumber<<"}\n";output.close();if(!output)throw std::runtime_error("Benchmark output failed");std::filesystem::rename(temporary,file);benchmarkWritten=true;}}return painted;
    }
    static bool promotedPointerMouse(){return (static_cast<ULONG_PTR>(GetMessageExtraInfo())&0xffffff00u)==0xff515700u;}
    void cancelGraphGesture(){const bool owned=topologyView.graph().gestureActive();topologyView.graph().cancelGesture();if(owned&&!dragging&&GetCapture()==window)ReleaseCapture();}
    bool graphInputAvailable() const{return snapshot.mode==em::Mode::Demo&&focus.active==2&&(views[2].context=="topology"||views[2].context=="overview")&&!zephyrMotion.visible()&&!modalMotion.visible()&&!pageMotion.active()&&!(rememberedContextOverlay&&contextMotion.visible());}
    bool routeGraphPointer(xu::PointerEvent phase,xu::Point point,xu::PointerButton button,std::uint64_t id=0){
        auto& graph=topologyView.graph();
        if(!graphInputAvailable())return false;
        if(!graph.gestureActive()&&!graphHit.contains(point))return false;
        const auto result=graph.pointer(phase,point,button,id);if(!result.handled)return graph.gestureActive();
        if(phase==xu::PointerEvent::Down){const auto node=graph.nodeAt(point);if(!node.empty())surface.setFocus("topology-node-"+node);}
        if(result.captured&&id==0&&GetCapture()!=window)SetCapture(window);
        if(!result.captured&&id==0&&GetCapture()==window)ReleaseCapture();
        if(result.selectionChanged)feedback(xu::SoundCue::Activate);
        if(phase==xu::PointerEvent::Up&&topologyView.dirty())saveTopology();
        if(result.changed)rebuild();return true;
    }
    LRESULT handle(HWND h,UINT message,WPARAM wp,LPARAM lp){
        LRESULT result{};if(xu::handleClientChromeMessage(h,message,wp,lp,48,chromeControls,fullscreen,result))return result;if(initialized&&agent.handleMessage(message,wp,lp,result))return result;
        if(((modalMotion.visible()&&modal.empty())||(zephyrMotion.visible()&&!zephyr))&&(message==WM_LBUTTONDOWN||message==WM_LBUTTONUP||message==WM_LBUTTONDBLCLK||message==WM_MOUSEWHEEL||message==WM_POINTERDOWN||message==WM_POINTERUP))return 0;
        switch(message){
        case WM_ERASEBKGND:return 1;
        case WM_PAINT:{PAINTSTRUCT ps{};BeginPaint(h,&ps);EndPaint(h,&ps);if(initialized&&!IsIconic(h)){std::string error;if(!paintFrame(&error)&&!error.empty())recordFault(error.c_str());}return 0;}
        case WM_SIZE:if(initialized&&wp!=SIZE_MINIMIZED)rebuild();return 0;
        case WM_DPICHANGED:{dpi=static_cast<float>(HIWORD(wp));const auto* r=reinterpret_cast<RECT*>(lp);SetWindowPos(h,nullptr,r->left,r->top,r->right-r->left,r->bottom-r->top,SWP_NOZORDER|SWP_NOACTIVATE);rebuild();return 0;}
        case WM_GETMINMAXINFO:{auto* limits=reinterpret_cast<MINMAXINFO*>(lp);limits->ptMinTrackSize={static_cast<LONG>(640*dpi/96),static_cast<LONG>(520*dpi/96)};return 0;}
        case WM_LBUTTONDOWN:{const xu::Point point{GET_X_LPARAM(lp)*96.f/dpi,GET_Y_LPARAM(lp)*96.f/dpi};if(promotedPointerMouse())break;if(routeGraphPointer(xu::PointerEvent::Down,point,xu::PointerButton::Left))return 0;if(modal.empty()&&!zephyr&&layout.context.w>0&&!layout.contextOverlay&&contextMotion.interactive()&&!contextMotion.active()&&std::abs(point.x-layout.context.right())<5){dragging=true;splitStart=point.x;splitWidth=layout.context.w;SetCapture(window);return 0;}break;}
        case WM_MBUTTONDOWN:if(!promotedPointerMouse()&&routeGraphPointer(xu::PointerEvent::Down,{GET_X_LPARAM(lp)*96.f/dpi,GET_Y_LPARAM(lp)*96.f/dpi},xu::PointerButton::Middle))return 0;break;
        case WM_MOUSEWHEEL:if(graphInputAvailable()){POINT point{GET_X_LPARAM(lp),GET_Y_LPARAM(lp)};ScreenToClient(h,&point);const xu::Point cursor{point.x*96.f/dpi,point.y*96.f/dpi};if(graphHit.contains(cursor)&&topologyView.graph().wheel(cursor,GET_WHEEL_DELTA_WPARAM(wp)/120.f)){saveTopology();rebuild();return 0;}}break;
        case WM_MOUSEMOVE:if(!promotedPointerMouse()&&routeGraphPointer(xu::PointerEvent::Move,{GET_X_LPARAM(lp)*96.f/dpi,GET_Y_LPARAM(lp)*96.f/dpi},xu::PointerButton::None))return 0;if(dragging){float x=GET_X_LPARAM(lp)*96.f/dpi;settings.contextWidth=std::clamp(static_cast<int>(std::lround(splitWidth+x-splitStart)),210,390);settings.contextWidthAutomatic=false;rebuild();return 0;}break;
        case WM_MBUTTONUP:case WM_LBUTTONUP:if(!promotedPointerMouse()&&routeGraphPointer(xu::PointerEvent::Up,{GET_X_LPARAM(lp)*96.f/dpi,GET_Y_LPARAM(lp)*96.f/dpi},message==WM_MBUTTONUP?xu::PointerButton::Middle:xu::PointerButton::Left))return 0;if(dragging){dragging=false;ReleaseCapture();save();return 0;}break;
        case WM_POINTERDOWN:case WM_POINTERUPDATE:case WM_POINTERUP:{POINTER_INFO info{};const auto id=GET_POINTERID_WPARAM(wp);if(GetPointerInfo(id,&info)&&info.pointerType!=PT_MOUSE){POINT point=info.ptPixelLocation;ScreenToClient(h,&point);if(routeGraphPointer(message==WM_POINTERDOWN?xu::PointerEvent::Down:message==WM_POINTERUP?xu::PointerEvent::Up:xu::PointerEvent::Move,{point.x*96.f/dpi,point.y*96.f/dpi},xu::PointerButton::Left,id))return 0;}break;}
        case WM_POINTERCAPTURECHANGED:if(topologyView.graph().pointer(xu::PointerEvent::Cancel,{},xu::PointerButton::None,GET_POINTERID_WPARAM(wp)).changed)rebuild();break;
        case WM_CAPTURECHANGED:dragging=false;if(topologyView.graph().pointer(xu::PointerEvent::Cancel,{}).changed)rebuild();break;
        case WM_KILLFOCUS:cancelGraphGesture();rebuild();break;
        case WM_ACTIVATEAPP:if(!wp){cancelGraphGesture();rebuild();}break;
        case WM_HOTKEY:if(static_cast<int>(wp)==EmergencyHotkey){stopAll();return 0;}break;
        case WM_TIMER:if(wp==RefreshTimer){refreshSnapshot();return 0;}if(wp==MotionTimer){animate();return 0;}if(wp==InputTimer){if(!topologyView.graph().gestureActive()&&graphics.pollGamepad(surface,.05f))rebuild();return 0;}break;
        case RefreshMessage:refreshSnapshot();return 0;
        case FaultMessage:{faultQueued=false;recoveringFault=true;const auto failure=banner;try{uiFaulted=!stopAll(false);banner=failure;rebuild();}catch(...){uiFaulted=true;if(qa||visual)PostMessageW(window,QaMessage+1,2,0);}recoveringFault=false;return 0;}
        case WM_CLOSE:voice.stop();if(!exitRequested&&settings.minimizeToTray&&!qa&&!visual){if(!agent.hideToTray())quit();}else quit();return 0;
        case WM_QUERYENDSESSION:if(fullscreen)toggleFullscreen();settings.windowplacement=os::captureWindowPlacement(window);save();return TRUE;
        case WM_ENDSESSION:if(wp){cancelGraphGesture();exitRequested=true;stopAll(false);saveTopology();core.disconnectLive();agent.shutdown();DestroyWindow(window);}return 0;
        case WM_DESTROY:voice.stop();KillTimer(window,RefreshTimer);KillTimer(window,MotionTimer);KillTimer(window,InputTimer);if(hotkeyRegistered){UnregisterHotKey(window,EmergencyHotkey);hotkeyRegistered=false;}PostQuitMessage(processExitCode);return 0;
        case QaMessage:try{if(!liveLabEndpoint.empty())captureLiveLab();else if(visual)captureVisualMatrix();else runQa();}catch(const std::exception& e){processExitCode=2;const auto failure=visual?std::filesystem::path(w(visualPath))/L"failure.txt":std::filesystem::path(w(qaPath));std::ofstream out(failure);out<<e.what();PostMessageW(window,QaMessage+1,2,0);}return 0;
        case QaMessage+1:processExitCode=static_cast<int>(wp);cancelGraphGesture();saveTopology();core.disconnectLive();agent.shutdown();DestroyWindow(window);return 0;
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
    void captureLiveLab(){
        // Explicit QA only: a fresh isolated profile, literal loopback R05 and a
        // disposable secret passed by the test harness. Normal startup uses
        // only an explicitly saved Live profile and its own stored credential.
        const std::string prefix="http://127.0.0.1:";const auto suffix=liveLabEndpoint.find("/r05",prefix.size());
        const auto port=suffix==std::string::npos?std::string{}:liveLabEndpoint.substr(prefix.size(),suffix-prefix.size());unsigned portNumber{};const auto parsed=std::from_chars(port.data(),port.data()+port.size(),portNumber);
        if(!liveLabEndpoint.starts_with(prefix)||!liveLabEndpoint.ends_with("/r05")||port.empty()||parsed.ec!=std::errc{}||parsed.ptr!=port.data()+port.size()||!portNumber||portNumber>65535)throw std::runtime_error("Live visual QA accepts only the literal loopback R05 lab endpoint");
        std::array<char,4096> secret{};const auto length=GetEnvironmentVariableA("EM_R05_TEST_TOKEN",secret.data(),static_cast<DWORD>(secret.size()));SetEnvironmentVariableW(L"EM_R05_TEST_TOKEN",nullptr);
        struct ClearSecret{std::array<char,4096>& value;~ClearSecret(){SecureZeroMemory(value.data(),value.size());}}clearSecret{secret};
        if(length!=64||!std::all_of(secret.begin(),secret.begin()+64,[](char c){return (c>='0'&&c<='9')||(c>='a'&&c<='f');}))throw std::runtime_error("Missing disposable lab credential");
        const auto directory=std::filesystem::path(w(visualPath));if(!directory.is_absolute()||std::filesystem::exists(directory))throw std::runtime_error("Use a new absolute Live capture directory");std::filesystem::create_directories(directory);
        const auto phases=agent.profilePath().parent_path()/L"r05-visual-phases";
        const auto phaseAttributes=GetFileAttributesW(phases.c_str());
        if(phaseAttributes==INVALID_FILE_ATTRIBUTES||!(phaseAttributes&FILE_ATTRIBUTE_DIRECTORY)||(phaseAttributes&FILE_ATTRIBUTE_REPARSE_POINT))throw std::runtime_error("Missing private visual-QA phase directory");
        const auto scope=endpointCredentialScope(liveLabEndpoint);std::string error;if(agent.readCredential(scope,&error)||!error.empty())throw std::runtime_error("Refusing to overwrite an existing credential");
        if(!agent.writeCredential(scope,"isolated-r05-qa",std::span<const std::uint8_t>(reinterpret_cast<const std::uint8_t*>(secret.data()),length),&error))throw std::runtime_error("Cannot create disposable Windows credential");SecureZeroMemory(secret.data(),secret.size());
        struct Cleanup{Application& app;std::string scope;~Cleanup(){try{app.core.disconnectLive();app.agent.eraseCredential(scope);}catch(...){}}}cleanup{*this,scope};
        settings.endpoint=liveLabEndpoint;settings.sound=settings.notifications=false;settings.minimizeToTray=false;settings.theme="dark";settings.contextCollapsed=false;settings.contextWidth=266;agent.setPreferences(settings);sizeClient(1280,720);connectLive(false);
        auto waitFor=[&](auto condition,const char* failure,int timeoutSeconds=15){
            const auto deadline=std::chrono::steady_clock::now()+std::chrono::seconds(timeoutSeconds);
            while(std::chrono::steady_clock::now()<deadline){
                applySnapshot(core.snapshot(),true);if(condition())return;
                MSG message{};while(PeekMessageW(&message,nullptr,0,0,PM_REMOVE)){
                    if(message.message==WM_QUIT){PostQuitMessage(static_cast<int>(message.wParam));throw std::runtime_error("Live QA interrupted");}
                    if(!key(message)){TranslateMessage(&message);DispatchMessageW(&message);}
                }
                if(!IsWindow(window))throw std::runtime_error("Live QA window closed");
                MsgWaitForMultipleObjectsEx(0,nullptr,20,QS_ALLINPUT,MWMO_INPUTAVAILABLE);
            }
            throw std::runtime_error(failure);
        };
        waitFor([&]{return snapshot.connected;},"Actual R05 source did not arrive");
        if(!snapshot.connected||!snapshot.sourceIsolatedLab||snapshot.workspaces.size()!=2||!snapshot.devices.empty()||!snapshot.organizations.empty()||!snapshot.people.empty())throw std::runtime_error("Actual scoped R05 source did not arrive or Demo/Live separation failed");banner.clear();
        std::vector<std::string> records,phaseRecords;std::string phaseName="baseline",viewportName="baseline",scrollName="top";int renderScale=0;
        auto capture=[&](const std::string& name){
            applySnapshot(core.snapshot(),true);rebuild();
            const auto personal=em::personalWorkspaceView(snapshot,!settings.endpoint.empty(),liveRequested);
            if(snapshot.mode!=em::Mode::Live||!snapshot.devices.empty()||!snapshot.organizations.empty()||!snapshot.people.empty()||
                (phaseName!="stopped"&&(!snapshot.sourceIsolatedLab||snapshot.sourceContract!="R05 workspace.list v1")))throw std::runtime_error("Live QA source separation failed");
            const auto before=graphics.diagnostics().presentedFrames;if(!paintFrame(&error))throw std::runtime_error("Live render failed: "+error);
            const auto d=graphics.diagnostics();if(!d.hardware||!d.lastFramePresented||d.presentedFrames<=before||!graphics.capture(directory/w(name+".png"),&error))throw std::runtime_error("Live QA requires a freshly presented hardware frame");
            const auto frame=graphics.lastCapture();if(!frame.presented||!frame.hardware||frame.frameNumber!=d.frameNumber)throw std::runtime_error("Live capture provenance mismatch");
            std::string ids="[",actions="[";for(const auto& item:personal.workspaces){if(ids.size()>1)ids+=',';ids+='\"'+escaped(item.id)+'\"';}ids+=']';
            for(const auto& item:surface.accessibility()){
                if(item.id.starts_with("live-")){
                    if(actions.size()>1)actions+=',';actions+="{\"id\":\""+escaped(item.id)+"\",\"name\":\""+escaped(item.name)+"\",\"enabled\":"+(item.enabled?"true":"false")+"}";
                }
            }
            actions+=']';
            records.push_back("{\"file\":\""+name+".png\",\"phase\":\""+phaseName+"\",\"status\":\""+std::string(em::personalWorkspaceStatusName(personal.status))+"\",\"frame\":"+std::to_string(frame.frameNumber)+
                ",\"width\":"+std::to_string(frame.pixelWidth)+",\"height\":"+std::to_string(frame.pixelHeight)+",\"dpi\":"+std::to_string(frame.dpi)+",\"os_dpi\":"+std::to_string(os::dpiForWindow(window))+
                ",\"scale_method\":\""+(controlledRenderDpi?"explicit_renderer_dpi_on_real_hwnd":"per_monitor_v2_os_dpi")+"\",\"scale\":"+(renderScale?std::to_string(renderScale):"null")+
                ",\"viewport\":\""+viewportName+"\",\"client_width_dip\":"+std::to_string(layout.width)+",\"scroll\":\""+scrollName+"\",\"scroll_offset_dip\":"+std::to_string(surface.scrollOffset("live-overview"))+
                ",\"hardware\":true,\"presented\":true,\"connected\":"+(snapshot.connected?"true":"false")+",\"authorized\":"+(personal.authorized?"true":"false")+
                ",\"revision\":"+std::to_string(snapshot.revision)+",\"rows\":"+std::to_string(snapshot.workspaces.size())+",\"ids\":"+ids+",\"actions\":"+actions+"}");
        };
        for(const auto& appearance:std::array<std::string,2>{"dark","light"}){settings.theme=appearance;applyTheme();focus.select(0);capture("Live-R05-"+appearance+"-home");focus.select(1);capture("Live-R05-"+appearance+"-workspaces");}
        settings.theme="dark";applyTheme();focus.select(4);views[4].context="integrations";capture("Live-R05-dark-source");focus.select(2);capture("Live-R05-dark-network-unavailable");focus.select(3);capture("Live-R05-dark-organization-unavailable");zephyr=true;capture("Live-R05-dark-zephyr");zephyr=false;
        struct Phase{const char* name;em::PersonalWorkspaceStatus status;std::vector<std::string> ids;};
        std::string longId="lab-long-workspace-";longId.resize(96,'w');
        const std::array<Phase,6> plan={{{"empty",em::PersonalWorkspaceStatus::Empty,{}},{"single-long",em::PersonalWorkspaceStatus::Single,{longId}},
            {"multiple",em::PersonalWorkspaceStatus::Multiple,{"lab-workspace-a","lab-workspace-b"}},{"scope-reduced",em::PersonalWorkspaceStatus::Single,{"lab-workspace-b"}},
            {"denied",em::PersonalWorkspaceStatus::Denied,{}},{"recovered",em::PersonalWorkspaceStatus::Single,{"lab-workspace-a"}}}};
        const float monitorDpi=static_cast<float>(os::dpiForWindow(window));
        struct RestoreDpi{Application& app;float value;~RestoreDpi(){app.controlledRenderDpi=false;app.dpi=value;}}restoreDpi{*this,monitorDpi};
        for(std::size_t index=0;index<plan.size();++index){
            const auto& phase=plan[index];phaseName=phase.name;const auto revision=snapshot.revision;
            const std::string stem="0"+std::to_string(index+1)+"-"+phase.name;
            const auto request=phases/w(stem+".request"),pending=phases/w(stem+".request.pending"),ack=phases/w(stem+".ack");
            if(std::filesystem::exists(request)||std::filesystem::exists(pending)||std::filesystem::exists(ack))throw std::runtime_error("Visual-QA phase files must be fresh");
            {std::ofstream out(pending,std::ios::binary);out<<phase.name<<'\n';out.close();if(!out)throw std::runtime_error("Cannot write visual-QA phase request");}std::filesystem::rename(pending,request);
            bool acknowledged=false;
            waitFor([&]{
                if(!acknowledged){
                    if(!std::filesystem::is_regular_file(ack))return false;
                    if(std::filesystem::file_size(ack)>64)throw std::runtime_error("Invalid visual-QA acknowledgement");
                    std::ifstream in(ack,std::ios::binary);std::string content((std::istreambuf_iterator<char>(in)),{});
                    if(content!=phaseName+"\n")throw std::runtime_error("Visual-QA acknowledgement mismatch");acknowledged=true;
                }
                if(snapshot.revision<=revision)return false;
                const auto personal=em::personalWorkspaceView(snapshot,true,liveRequested);
                std::vector<std::string> ids;for(const auto& item:personal.workspaces)ids.push_back(item.id);
                return personal.status==phase.status&&ids==phase.ids;
            },"Actual R05 authority phase did not arrive");
            phaseRecords.push_back("{\"phase\":\""+phaseName+"\",\"revision\":"+std::to_string(snapshot.revision)+",\"previous_revision\":"+std::to_string(revision)+"}");
            banner.clear();focus.select(0);modal.clear();narrowContextOpen=false;controlledRenderDpi=true;
            for(const int scale:std::array<int,5>{100,125,150,175,200}){
                if(index>=3&&scale!=100)continue;renderScale=scale;dpi=96.f*static_cast<float>(scale)/100.f;
                for(const bool narrow:std::array<bool,2>{false,true}){
                    viewportName=narrow?"narrow":"wide";sizeClient(narrow?820.f:1280.f,820.f);surface.setScrollOffset("live-overview",0);scrollName="top";
                    const auto name="Personal-"+phaseName+"-"+std::to_string(scale)+"-"+viewportName;capture(name);
                    if(phaseName=="single-long"){surface.setScrollOffset("live-overview",224);scrollName="card";capture(name+"-card");}
                }
            }
        }
        controlledRenderDpi=false;dpi=monitorDpi;renderScale=0;viewportName="baseline";scrollName="top";surface.setScrollOffset("live-overview",0);sizeClient(1280,720);focus.select(0);rebuild();
        if(!surface.setFocus("live-disconnect"))throw std::runtime_error("Personal stop action is not focusable");
        const auto stopBegin=std::chrono::steady_clock::now();if(!surface.key(xu::Key::Enter))throw std::runtime_error("Personal stop action did not activate");
        const auto stopMs=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-stopBegin).count();
        if(liveRequested||snapshot.connected||!snapshot.workspaces.empty())throw std::runtime_error("Personal stop action retained source rows");phaseName="stopped";focus.select(1);capture("Live-R05-dark-stopped");
        // The ordinary second process receives neither a token nor QA/endpoint
        // arguments. Keep this exact disposable credential alive only while
        // the owner harness proves startup reads and closes that owned process.
        settings.windowplacement=os::captureWindowPlacement(window);
        if(settings.mode!="live"||settings.endpoint!=liveLabEndpoint||!agent.saveSettings(settings,&error))throw std::runtime_error("Cannot preserve the disposable saved Live profile");
        const auto resumeRequest=phases/L"07-normal-startup.request",resumePending=phases/L"07-normal-startup.request.pending",resumeAck=phases/L"07-normal-startup.ack";
        if(std::filesystem::exists(resumeRequest)||std::filesystem::exists(resumePending)||std::filesystem::exists(resumeAck))throw std::runtime_error("Startup-QA handshake must be fresh");
        {std::ofstream out(resumePending,std::ios::binary);out<<"normal-startup\n";out.close();if(!out)throw std::runtime_error("Cannot write startup-QA request");}std::filesystem::rename(resumePending,resumeRequest);
        waitFor([&]{
            if(!std::filesystem::is_regular_file(resumeAck))return false;
            if(std::filesystem::file_size(resumeAck)>64)throw std::runtime_error("Invalid startup-QA acknowledgement");
            std::ifstream in(resumeAck,std::ios::binary);std::string content((std::istreambuf_iterator<char>(in)),{});
            if(content!="normal-startup\n")throw std::runtime_error("Startup-QA acknowledgement mismatch");return true;
        },"Owned normal-startup acceptance did not finish",30);
        if(!agent.eraseCredential(scope,&error)||agent.readCredential(scope,&error)||!error.empty())throw std::runtime_error("Disposable credential cleanup failed");
        const auto d=graphics.diagnostics();std::ofstream out(directory/L"live-captures.json",std::ios::binary);out<<"{\"schema\":2,\"application\":\"EmergMesh Companion 0.6.0\",\"pid\":"<<GetCurrentProcessId()<<",\"mode\":\"isolated actual R05 HTTP + WinHTTP + Windows Credential Manager\",\"contract\":\"workspace.list\",\"hardware\":"<<(d.hardware?"true":"false")<<",\"adapter\":\""<<escaped(d.adapter)<<"\",\"os_dpi\":"<<os::dpiForWindow(window)<<",\"stop_ms\":"<<stopMs<<",\"stop_action\":\"shared_surface_enter_on_live_disconnect\",\"credential_removed\":true,\"startup_resume_harness_acknowledged\":true,\"phases\":[";
        for(size_t i=0;i<phaseRecords.size();++i){if(i)out<<',';out<<phaseRecords[i];}out<<"],\"captures\":[";for(size_t i=0;i<records.size();++i){if(i)out<<',';out<<records[i];}out<<"]}\n";out.flush();if(!out)throw std::runtime_error("Live capture metadata write failed");PostMessageW(window,QaMessage+1,0,0);
    }
    void captureVisualMatrix(){
        quiet=true;settings.sound=false;settings.notifications=false;agent.setPreferences(settings);const auto directory=std::filesystem::path(w(visualPath));if(!directory.is_absolute())throw std::runtime_error("Visual capture directory must be absolute");std::filesystem::create_directories(directory);
        core=em::Core(em::Mode::Demo,em::Role::Admin);applySnapshot(core.snapshot(),true);settings.contextWidth=266;settings.contextCollapsed=false;sizeClient(1363,936);std::vector<std::string> records;
        auto capture=[&](const std::string& name){rebuild();std::string error;const auto before=graphics.diagnostics().presentedFrames;if(!paintFrame(&error))throw std::runtime_error("Render: "+error);const auto presented=graphics.diagnostics();if(!presented.lastFramePresented||presented.presentedFrames<=before)throw std::runtime_error("Capture requires a fresh, visible successful Present: "+name);const auto file=directory/w(name+".png");if(!graphics.capture(file,&error))throw std::runtime_error("Capture: "+error);const auto frame=graphics.lastCapture();if(!frame.presented||frame.frameNumber!=presented.frameNumber||!frame.hardware)throw std::runtime_error("Capture evidence does not match the freshly presented hardware frame");records.push_back("{\"file\":\""+name+".png\",\"width\":"+std::to_string(frame.pixelWidth)+",\"height\":"+std::to_string(frame.pixelHeight)+",\"dpi\":"+std::to_string(frame.dpi)+",\"os_dpi\":"+std::to_string(os::dpiForWindow(window))+",\"scale_method\":\""+(controlledRenderDpi?"explicit_renderer_dpi_on_real_hwnd":"per_monitor_v2_os_dpi")+"\",\"motion_probe\":"+(visualMotionProbe?"true":"false")+",\"hardware\":"+(frame.hardware?"true":"false")+",\"presented\":"+(frame.presented?"true":"false")+",\"frame\":"+std::to_string(frame.frameNumber)+"}");};
        for(const auto& appearance:std::array<std::string,2>{"dark","light"}){settings.theme=appearance;applyTheme();for(size_t i=0;i<5;i++){focus.select(i);views[i].selected.clear();views[i].query.clear();views[i].context=i==1?"all":i==2?"topology":i==4?"general":"overview";zephyr=false;modal.clear();surface.setScrollOffset("home-page",0);surface.setScrollOffset("network-page",0);capture("After-060-"+appearance+"-"+std::array<std::string,5>{"home","devices","network","organization","system"}[i]);}zephyr=true;surface.setScrollOffset("zephyr-scroll",0);capture("After-060-"+appearance+"-zephyr");zephyr=false;}
        settings.theme="dark";applyTheme();selectDevice("ws-anna");capture("After-060-dark-device-overview");views[1].tab="desktop";capture("After-060-dark-remote-ready");auto request=execute("session.request","ws-anna");capture("After-060-dark-remote-consent");if(request.ok)execute("session.consent",request.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});capture("After-060-dark-remote-active");stopAll(false);capture("After-060-dark-remote-stopped");
        focus.select(3);views[3].selected="anna";views[3].tab="overview";for(const auto& p:snapshot.people)if(p.name.find("Анна")!=std::string::npos)views[3].selected=p.id;capture("After-060-dark-person-profile");focus.select(4);views[4].context="appearance";capture("After-060-dark-appearance");modal="roles";capture("After-060-dark-roles");modal.clear();
        for(int role=1;role<4;role++){changeRole(static_cast<em::Role>(role));focus.select(0);capture("After-060-dark-home-"+em::roleId(core.role()));}
        changeRole(em::Role::Admin);focus.select(1);views[1].selected.clear();views[1].context="all";sizeClient(1024,768);capture("After-060-dark-devices-1024");sizeClient(820,680);narrowContextOpen=false;capture("After-060-dark-devices-820");narrowContextOpen=true;capture("After-060-dark-context-820");zephyr=true;capture("After-060-dark-zephyr-820");zephyr=false;narrowContextOpen=false;focus.select(0);sizeClient(1280,720);capture("After-060-dark-home-1280dip");settings.theme="light";applyTheme();capture("After-060-light-home-1280dip");settings.theme="dark";applyTheme();sizeClient(1363,882);ShowWindow(window,SW_MAXIMIZE);capture("After-060-dark-maximized");ShowWindow(window,SW_RESTORE);toggleFullscreen();capture("After-060-dark-fullscreen");settings.theme="light";applyTheme();capture("After-060-light-fullscreen");toggleFullscreen();settings.theme="dark";applyTheme();capture("After-060-dark-restored");
        // The OS monitor scaling is unchanged. Render the real HWND at five
        // explicit library DPI values and record both values in every frame.
        const float monitorDpi=static_cast<float>(os::dpiForWindow(window));
        if(!fullscreen)toggleFullscreen();
        controlledRenderDpi=true;
        for(const int scale:std::array<int,5>{100,125,150,175,200}){
            dpi=96.f*static_cast<float>(scale)/100.f;
            for(const auto& appearance:std::array<std::string,2>{"dark","light"}){
                settings.theme=appearance;zephyr=false;modal.clear();narrowContextOpen=false;applyTheme();
                for(size_t section=0;section<5;++section){focus.select(section);views[section].selected.clear();views[section].query.clear();views[section].context=section==1?"all":section==2?"topology":section==4?"general":"overview";surface.setScrollOffset("home-page",0);surface.setScrollOffset("network-page",0);capture("DPI-"+std::to_string(scale)+"-"+appearance+"-"+std::array<std::string,5>{"home","devices","network","organization","system"}[section]);}
            }
        }
        controlledRenderDpi=false;dpi=monitorDpi;if(fullscreen)toggleFullscreen();sizeClient(1280,720);settings.theme="dark";applyTheme();
        focus.select(2);views[2].context="topology";views[2].selected.clear();rebuild();topologyView.graph().setGrouping("organization");topologyView.graph().fit();capture("After-060-dark-network-grouped");
        std::vector<std::string> groupIds;for(const auto& group:topologyView.graph().groups())groupIds.push_back(group.id);for(const auto& id:groupIds)topologyView.graph().setCollapsed(id,true);topologyView.graph().fit();capture("After-060-dark-network-collapsed");
        topologyView.graph().setGrouping("");topologyView.graph().fit();toggleTopologyFullscreen();capture("After-060-dark-network-fullscreen");toggleTopologyFullscreen();
        // Sample shared transitions at deterministic intermediate phases. These
        // are visual evidence of opacity/geometry, not wall-clock frame timings.
        focus.select(0);rebuild();visualMotionProbe=true;settings.reducedMotion=false;pageMotion.restart();pageMotion.tick(.065f);capture("Motion-page-enter-65ms");pageMotion.finish();
        zephyr=true;zephyrMotion.setVisible(true);zephyrMotion.tick(.085f);capture("Motion-zephyr-enter-85ms");zephyrMotion.finish();zephyr=false;zephyrMotion.setVisible(false);zephyrMotion.tick(.055f);capture("Motion-zephyr-exit-55ms");zephyrMotion.finish();
        modal="roles";modalMotion.setVisible(true);modalMotion.tick(.055f);capture("Motion-dialog-enter-55ms");modalMotion.finish();modal.clear();modalMotion.setVisible(false);modalMotion.tick(.04f);capture("Motion-dialog-exit-40ms");modalMotion.finish();
        focus.select(1);views[1].selected.clear();rebuild();pageMotion.finish();contextMotion.finish();em::requestContextPanelExpansion(settings,narrowContextOpen,false);rebuild();contextMotion.tick(.065f);capture("Motion-context-exit-65ms");contextMotion.finish();em::requestContextPanelExpansion(settings,narrowContextOpen,true);rebuild();contextMotion.tick(.085f);capture("Motion-context-enter-85ms");contextMotion.finish();
        visualMotionProbe=false;rebuild();recordContextInteraction(directory);benchmarkGraphFrames(directory);
        const auto diagnostics=graphics.diagnostics();std::ofstream out(directory/L"captures.json",std::ios::binary);out<<"{\"application\":\"EmergMesh Companion 0.6.0\",\"engine\":\"ExoUI\",\"capture\":\"last presented GPU frame of real HWND\",\"adapter\":\""<<escaped(diagnostics.adapter)<<"\",\"driverType\":\""<<escaped(diagnostics.driverType)<<"\",\"hardware\":"<<(diagnostics.hardware?"true":"false")<<",\"captures\":[";for(size_t i=0;i<records.size();i++){if(i)out<<',';out<<records[i];}out<<"]}\n";out.flush();if(!out.good())throw std::runtime_error("Capture metadata write failed");PostMessageW(window,QaMessage+1,diagnostics.hardware?0:3,0);
    }
    void recordContextInteraction(const std::filesystem::path& parent){
        // Explicit visual QA only. The ordinary message loop/MotionTimer drives
        // animation; capture sampling never advances a transition or invalidates
        // an idle scene. Only this HWND's retained hardware frames are exported.
        if(!visual||!graphics.diagnostics().hardware)throw std::runtime_error("Interaction recording requires explicit hardware visual QA");
        const auto directory=parent/L"Interaction-context-070";
        if(std::filesystem::exists(directory)||!std::filesystem::create_directory(directory))throw std::runtime_error("Use a new interaction evidence directory");
        const auto savedPreferences=static_cast<const em::ContextPanelPreferences&>(settings);
        const auto savedViews=views;const auto savedSection=focus.active;const bool savedExplicit=narrowContextOpen;
        static_cast<em::ContextPanelPreferences&>(settings)={};modal.clear();zephyr=false;narrowContextOpen=false;visualMotionProbe=false;
        focus.select(1);views[1].context="all";views[1].selected.clear();sizeClient(1363,820);rebuild();UpdateWindow(window);
        pageMotion.finish();contextMotion.finish();surface.tick(1.f);rebuild();UpdateWindow(window);
        visualMotionProbe=true;
        struct Step{int at;const char* name;int section;int width;};
        const std::array<Step,21> steps={{{0,"section-network",2,0},{70,"section-people",3,0},{140,"section-devices",1,0},
            {500,"context-close",-1,0},{540,"context-reopen",-1,0},{950,"section-network",2,0},
            {1020,"section-people",3,0},{1300,"section-network",2,0},{1400,"window-narrow",-2,900},
            {1470,"context-open-during-collapse",-1,0},{1900,"overlay-close",-1,0},{1970,"overlay-reopen",-1,0},
            {2110,"window-dock-during-open",-2,1000},{2190,"window-reverse-to-overlay",-2,900},{2270,"window-resume-dock",-2,1000},
            {2400,"overlay-close",-1,0},{2800,"window-wide",-2,1363},{2900,"context-open",-1,0},
            {2970,"section-people-during-open",3,0},{3500,"section-settings",4,0},{4100,"section-devices",1,0}}};
        const auto startedRecording=std::chrono::steady_clock::now();
        const auto elapsed=[&]{return std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-startedRecording).count();};
        const auto initialPresented=graphics.diagnostics().presentedFrames;
        auto previousPresented=initialPresented;std::uint64_t previousFrame{};
        std::vector<std::string> frames,events;std::size_t next{};double lastCapture=-1000.;int widthInterruptions{},toggleInterruptions{},dockingOverlapFrames{};
        const auto pump=[&]{MSG message{};for(int count=0;count<64&&PeekMessageW(&message,nullptr,0,0,PM_REMOVE);++count){
            if(message.message==WM_QUIT){PostQuitMessage(static_cast<int>(message.wParam));throw std::runtime_error("Interaction recording interrupted by window shutdown");}
            if(!key(message)){TranslateMessage(&message);DispatchMessageW(&message);}
        }if(!IsWindow(window))throw std::runtime_error("Interaction recording window closed");};
        const auto writeManifest=[&](bool ok,std::string failure){
            const auto path=directory/L"recording.json";if(std::filesystem::exists(path))return;
            const auto final=graphics.diagnostics();std::ofstream out(path,std::ios::binary);
            out<<"{\"schema\":1,\"ok\":"<<(ok?"true":"false")<<",\"kind\":\"programmed actual HWND and Surface interaction\",\"data_model\":\"isolated Demo fixture; no real infrastructure or remote desktop transport\",\"physical_input_tested\":false,\"performance_baseline\":false,\"clock\":\"steady_clock milliseconds from recording start; observed_ms is capture observation, not a GPU timestamp\",\"animation_driver\":\"existing application message loop and MotionTimer, no synthetic dt\",\"capture_source\":\"fresh retained hardware Present of the owned HWND only\",\"capture_interval_min_ms\":80,\"capture_limit\":60,\"duration_ms\":"<<elapsed()<<",\"pid\":"<<GetCurrentProcessId()<<",\"adapter\":\""<<escaped(final.adapter)<<"\",\"presentations_during_recording\":"<<(final.presentedFrames-initialPresented)<<",\"uncaptured_presentations\":"<<(final.presentedFrames-initialPresented-frames.size())<<",\"gaps\":\"sampling is bounded; per-frame presentation_gap and uncaptured_presentations retain omissions\",\"width_interruptions\":"<<widthInterruptions<<",\"toggle_interruptions\":"<<toggleInterruptions<<",\"docking_overlap_frames\":"<<dockingOverlapFrames<<",\"settled\":"<<(!animationsActive()&&!motionTimerRunning?"true":"false")<<",\"failure\":\""<<escaped(failure)<<"\",\"actions\":[";
            for(std::size_t i=0;i<events.size();++i){if(i)out<<',';out<<events[i];}out<<"],\"frames\":[";
            for(std::size_t i=0;i<frames.size();++i){if(i)out<<',';out<<frames[i];}out<<"]}\n";out.close();
            if(!out)throw std::runtime_error("Interaction manifest write failed");
        };
        try{
            while(elapsed()<5000.){
                pump();
                if(next<steps.size()&&elapsed()>=steps[next].at){
                    const auto& step=steps[next++];const auto before=elapsed();const bool active=contextMotion.active(),wasVisible=contextResolved.contextVisible;
                    if(step.section>=0){
                        if(!surface.setFocus("nav-"+std::to_string(step.section))||!surface.key(xu::Key::Enter)||focus.active!=static_cast<std::size_t>(step.section))throw std::runtime_error("Scheduled Surface navigation was not accepted");
                        if(active)++widthInterruptions;
                    }else if(step.width){sizeClient(static_cast<float>(step.width),820);if(active)++widthInterruptions;}
                    else{
                        // WM_SYSKEYDOWN carries the native ALT context bit. No
                        // global SendInput, hook, or another window is involved.
                        if(!PostMessageW(window,WM_SYSKEYDOWN,'C',static_cast<LPARAM>((std::uintptr_t{1}<<29)|1)))throw std::runtime_error("Cannot queue owned context shortcut");
                        pump();if(contextResolved.contextVisible==wasVisible)throw std::runtime_error("Scheduled context shortcut did not change its target");
                        if(active)++toggleInterruptions;
                    }
                    events.push_back("{\"ordinal\":"+std::to_string(next)+",\"name\":\""+step.name+"\",\"scheduled_ms\":"+std::to_string(step.at)+",\"invoked_ms\":"+std::to_string(before)+",\"completed_ms\":"+std::to_string(elapsed())+",\"interrupted_context_motion\":"+(active?"true":"false")+"}");
                }
                // Flush only an already invalidated scene; this does not make
                // the settled application render continuously for the recorder.
                UpdateWindow(window);const auto presented=graphics.diagnostics();const auto observed=elapsed();
                if(frames.size()<60&&observed-lastCapture>=80.&&presented.presentedFrames>previousPresented&&presented.lastFramePresented){
                    if(!presented.hardware)throw std::runtime_error("Recording lost hardware rendering");
                    std::ostringstream name;name<<"frame-"<<std::setw(6)<<std::setfill('0')<<(frames.size()+1)<<".png";std::string error;
                    if(!graphics.capture(directory/w(name.str()),&error))throw std::runtime_error("Interaction capture failed: "+error);
                    const auto frame=graphics.lastCapture();
                    if(!frame.hardware||!frame.presented||frame.frameNumber!=presented.frameNumber||frame.frameNumber<=previousFrame)throw std::runtime_error("Interaction frame provenance mismatch");
                    const auto model=contextMotion.frame();
                    const auto overlap=xu::intersect(model.clip,model.layout.workspace);
                    if(!overlap.empty()&&!rememberedContextOverlay)throw std::runtime_error("A presented context overlap lost draw/input ownership");
                    if(!contextResolved.expanded.contextOverlay&&!overlap.empty())++dockingOverlapFrames;
                    frames.push_back("{\"ordinal\":"+std::to_string(frames.size()+1)+",\"file\":\""+name.str()+"\",\"observed_ms\":"+std::to_string(observed)+",\"captured_ms\":"+std::to_string(elapsed())+",\"frame_number\":"+std::to_string(frame.frameNumber)+",\"presented_count\":"+std::to_string(presented.presentedFrames)+",\"presentation_gap\":"+std::to_string(presented.presentedFrames-previousPresented-1)+",\"hardware\":true,\"presented\":true,\"width\":"+std::to_string(frame.pixelWidth)+",\"height\":"+std::to_string(frame.pixelHeight)+",\"dpi\":"+std::to_string(frame.dpi)+",\"context_width_dip\":"+std::to_string(model.layout.context.w)+",\"context_revealed_dip\":"+std::to_string(model.clip.w)+",\"workspace_left_dip\":"+std::to_string(model.layout.workspace.x)+",\"context_clip_left_dip\":"+std::to_string(model.clip.x)+",\"context_workspace_overlap_dip\":"+std::to_string(overlap.w)+",\"target_context_overlay\":"+(contextResolved.expanded.contextOverlay?"true":"false")+",\"context_owns_workspace\":"+(rememberedContextOverlay?"true":"false")+",\"motion_active\":"+(contextMotion.active()?"true":"false")+"}");
                    previousPresented=presented.presentedFrames;previousFrame=frame.frameNumber;lastCapture=observed;
                }
                MsgWaitForMultipleObjectsEx(0,nullptr,8,QS_ALLINPUT,MWMO_INPUTAVAILABLE);
            }
            pump();UpdateWindow(window);
            if(next!=steps.size()||frames.size()<8||widthInterruptions<1||toggleInterruptions<1||dockingOverlapFrames<1||elapsed()>6000.||animationsActive()||motionTimerRunning)throw std::runtime_error("Bounded interaction recording did not qualify its actions, interruptions, docking overlap or idle settlement");
            writeManifest(true,{});
        }catch(const std::exception& error){try{writeManifest(false,error.what());}catch(...){}throw;}
        static_cast<em::ContextPanelPreferences&>(settings)=savedPreferences;views=savedViews;focus.select(savedSection);narrowContextOpen=savedExplicit;
        visualMotionProbe=false;contextRestoreFocusPending=contextOpenFocusPending=false;contextOpenerFocus.clear();rebuild();
    }
    void benchmarkGraphFrames(const std::filesystem::path& directory){
        std::ofstream out(directory/L"frame-benchmark.json",std::ios::binary);
        out<<"{\"schema\":2,\"hardware\":"<<(graphics.diagnostics().hardware?"true":"false")<<",\"adapter\":\""<<escaped(graphics.diagnostics().adapter)<<"\",\"method\":\"Synthetic graph on actual HWND; scene CPU includes deferred Surface.render materialization, elapsed Direct2D submission includes driver waits and retained-frame copy, and Present blocking is separate. Static, pan, cursor-anchored zoom and deterministic irregular links exercise vector drawing each frame. No GPU timestamps. QA capture retention enabled. R2 scene timing omitted deferred materialization and is not directly comparable.\",\"samples\":[";
        bool comma=false;
        for(const int count:std::array<int,2>{1000,5000}){
            xu::GraphDocument document;document.nodes.reserve(count);document.links.reserve(count-1);
            for(int i=0;i<count;++i){xu::GraphNode node;node.id="benchmark-"+std::to_string(i);node.label="QA node "+std::to_string(i);node.secondary="Synthetic performance fixture";node.status=i%17==0?xu::GraphStatus::Warning:xu::GraphStatus::Online;document.nodes.push_back(std::move(node));if(i){xu::GraphLink link;link.id="link-"+std::to_string(i);link.source="benchmark-"+std::to_string(i-1);link.target="benchmark-"+std::to_string(i);link.status=xu::GraphStatus::Online;document.links.push_back(std::move(link));}}
            for(const auto& mode:std::array<std::string,4>{"static","pan","zoom","irregular"}){
                auto fixture=document;
                if(mode=="irregular"){for(int i=1;i<count;++i){const auto source=static_cast<std::uint32_t>(i);auto target=(source*2654435761u+1013904223u)%static_cast<std::uint32_t>(count);if(target==source)target=(target+1u)%static_cast<std::uint32_t>(count);fixture.links[static_cast<std::size_t>(i-1)].source="benchmark-"+std::to_string(source);fixture.links[static_cast<std::size_t>(i-1)].target="benchmark-"+std::to_string(target);}}
                xu::GraphView canvas;canvas.setDocument(std::move(fixture));Rect rect{24,72,layout.width-48,layout.height-96};canvas.setViewport(rect);canvas.fit();
                const float initialZoom=canvas.zoom();xu::Point previousPan{};
                std::vector<double> scene,draw,present,visible,links,operationCounts,cacheHits,cacheMisses,cacheFallbacks,cacheEntries,cacheCreations;std::uint64_t operations{};
                for(int frame=0;frame<65;++frame){
                    const auto begin=std::chrono::steady_clock::now();const float phase=static_cast<float>(frame);
                    if(mode=="pan"){const xu::Point target{std::sin(phase*.11f)*32.f,std::cos(phase*.09f)*20.f};canvas.panBy({target.x-previousPan.x,target.y-previousPan.y});previousPan=target;}
                    else if(mode=="zoom"){const float target=initialZoom*(1.f+.12f*std::sin(phase*.17f));canvas.zoomAt({rect.x+rect.w*.5f,rect.y+rect.h*.5f},target/canvas.zoom());}
                    surface.begin(theme);surface.rect({0,0,layout.width,layout.height},theme.base);surface.text({24,24,layout.width-48,30},"ExoUI · synthetic graph QA · "+std::to_string(count)+" nodes · "+mode,theme.typography(14,600));canvas.draw(surface,rect,theme,"perf");surface.end();(void)surface.render();
                    const auto built=std::chrono::steady_clock::now();std::string error;if(!paintFrame(&error))throw std::runtime_error("Frame benchmark failed: "+error);const auto d=graphics.diagnostics();if(!d.lastFramePresented||!d.hardware)throw std::runtime_error("Frame benchmark requires a hardware Present");
                    if(frame>=5){const auto stats=canvas.stats();scene.push_back(std::chrono::duration<double,std::milli>(built-begin).count());draw.push_back(d.lastDrawCpuMilliseconds);present.push_back(d.lastPresentWaitMilliseconds);visible.push_back(static_cast<double>(stats.visibleNodes));links.push_back(static_cast<double>(stats.visibleLinks));operationCounts.push_back(static_cast<double>(d.lastSceneOperations));cacheHits.push_back(static_cast<double>(d.lastGeometryCacheHits));cacheMisses.push_back(static_cast<double>(d.lastGeometryCacheMisses));cacheFallbacks.push_back(static_cast<double>(d.lastGeometryCacheFallbacks));cacheEntries.push_back(static_cast<double>(d.geometryCacheEntries));cacheCreations.push_back(static_cast<double>(d.lastGeometryCacheCreations));operations=d.lastSceneOperations;}
                }
                const auto stats=canvas.stats();if(comma)out<<',';comma=true;out<<"{\"nodes\":"<<count<<",\"mode\":\""<<mode<<"\",\"visible_nodes\":"<<stats.visibleNodes<<",\"visible_links\":"<<stats.visibleLinks<<",\"detailed_nodes\":"<<stats.detailedNodes<<",\"scene_operations\":"<<operations<<",\"frames\":60,\"warmup_frames\":5,\"geometry_realizations_available\":"<<(graphics.diagnostics().geometryRealizationsAvailable?"true":"false");
                auto values=[&](const char* name,const std::vector<double>& data){out<<",\""<<name<<"\":[";for(size_t i=0;i<data.size();++i){if(i)out<<',';out<<data[i];}out<<']';};values("scene_cpu_ms",scene);values("draw_cpu_ms",draw);values("present_wait_ms",present);values("visible_node_samples",visible);values("visible_link_samples",links);values("scene_operation_samples",operationCounts);values("geometry_cache_hits",cacheHits);values("geometry_cache_misses",cacheMisses);values("geometry_cache_fallbacks",cacheFallbacks);values("geometry_cache_entries",cacheEntries);values("geometry_cache_creations",cacheCreations);out<<'}';
            }
        }
        out<<"]}\n";out.flush();if(!out)throw std::runtime_error("Frame benchmark output failed");rebuild();
    }
    template<class Check> void runContextPanelQa(Check&& check){
        const auto savedPreferences=static_cast<const em::ContextPanelPreferences&>(settings);
        const auto savedViews=views;const auto savedSection=focus.active;const auto savedDpi=dpi;
        const bool savedProbe=visualMotionProbe,savedControlled=controlledRenderDpi,savedExplicit=narrowContextOpen;
        const float savedWidth=layout.width,savedHeight=layout.height;
        static_cast<em::ContextPanelPreferences&>(settings)={};visualMotionProbe=false;modal.clear();zephyr=false;
        focus.select(2);views[2].context="topology";views[2].selected.clear();narrowContextOpen=false;sizeClient(900,720);
        check("adaptive_canvas_auto_collapse_preserves_intent",layout.width>850&&contextResolved.automaticallyCollapsed&&!contextMotion.visible()&&!settings.contextCollapsed);
        const bool opened=surface.setFocus("open-context")&&surface.key(xu::Key::Enter);
        check("adaptive_explicit_open_overrides_capacity_collapse",opened&&contextResolved.contextVisible&&layout.contextOverlay&&surface.focusScope()=="context");
        surface.setFocus("search-2");surface.composition("т");MSG imeShortcut{};imeShortcut.hwnd=window;imeShortcut.message=WM_SYSKEYDOWN;imeShortcut.wParam='C';imeShortcut.lParam=static_cast<LPARAM>((std::uintptr_t{1}<<29)|1);
        check("adaptive_context_shortcut_preserves_ime_composition",surface.caret().composing&&!key(imeShortcut)&&surface.caret().composing&&contextResolved.contextVisible);surface.composition("");
        const bool closed=surface.setFocus("shell-111")&&surface.key(xu::Key::Enter);
        check("adaptive_wide_overlay_close_changes_real_intent",closed&&!contextMotion.visible()&&settings.contextCollapsed&&!narrowContextOpen);
        check("adaptive_close_restores_opener_focus",surface.focusId()=="open-context");
        settings.contextPinned=true;requestContextExpansion(true);
        check("adaptive_pin_uses_bounded_overlay",contextResolved.contextVisible&&layout.contextOverlay&&contextMotion.frame().clip.right()<=layout.width);
        visualMotionProbe=true;pageMotion.finish();sizeClient(1000,720);
        check("adaptive_docking_overlap_keeps_draw_and_input_ownership",!contextResolved.expanded.contextOverlay&&rememberedContextOverlay&&
            !xu::intersect(contextMotion.frame().clip,layout.workspace).empty()&&surface.focusScope()=="context"&&!graphInputAvailable());
        const auto blockedNavigation=layout.navigation[1];
        surface.pointer(xu::PointerEvent::Down,blockedNavigation.x+blockedNavigation.w*.5f,blockedNavigation.y+blockedNavigation.h*.5f);
        surface.pointer(xu::PointerEvent::Up,blockedNavigation.x+blockedNavigation.w*.5f,blockedNavigation.y+blockedNavigation.h*.5f);
        check("adaptive_docking_overlap_blocks_click_through",focus.active==2&&!surface.setFocus("nav-1"));
        contextMotion.tick(.1f);rebuild();const auto midDock=contextMotion.frame();
        check("adaptive_mid_dock_keeps_context_scope",rememberedContextOverlay&&surface.focusScope()=="context"&&!graphInputAvailable());
        sizeClient(900,720);
        check("adaptive_dock_reversal_keeps_current_reservation",layout.workspace.x==midDock.layout.workspace.x&&
            contextMotion.frame().clip.w==midDock.clip.w&&rememberedContextOverlay&&surface.focusScope()=="context");
        contextMotion.tick(.05f);rebuild();const auto midReturn=contextMotion.frame();sizeClient(1000,720);
        check("adaptive_return_to_dock_keeps_current_reservation",layout.workspace.x==midReturn.layout.workspace.x&&
            contextMotion.frame().clip.w==midReturn.clip.w&&rememberedContextOverlay&&!graphInputAvailable());
        contextMotion.finish();rebuild();
        check("adaptive_completed_dock_releases_overlay_ownership",!rememberedContextOverlay&&surface.focusScope().empty()&&
            xu::intersect(contextMotion.frame().clip,layout.workspace).empty()&&graphInputAvailable());
        visualMotionProbe=false;sizeClient(900,720);visualMotionProbe=true;sizeClient(1000,720);contextMotion.tick(.1f);rebuild();
        goBack();
        check("adaptive_back_during_docking_closes_without_click_through",settings.contextCollapsed&&!contextMotion.interactive()&&
            rememberedContextOverlay&&surface.focusScope()=="context"&&!graphInputAvailable());
        contextMotion.finish();rebuild();
        check("adaptive_closed_docking_panel_releases_scope",!contextMotion.visible()&&surface.focusScope().empty());
        visualMotionProbe=false;sizeClient(900,720);requestContextExpansion(true);
        goBack();check("adaptive_back_closes_pinned_overlay",settings.contextPinned&&settings.contextCollapsed&&!contextMotion.visible());
        requestContextExpansion(true);visualMotionProbe=true;surface.setFocus("shell-111");surface.key(xu::Key::Enter);
        check("adaptive_closing_rejects_focus_and_graph_input",contextMotion.visible()&&!contextMotion.interactive()&&!surface.setFocus("shell-111")&&!graphInputAvailable());
        const auto nav=layout.navigation[1];surface.pointer(xu::PointerEvent::Down,nav.x+nav.w*.5f,nav.y+nav.h*.5f);surface.pointer(xu::PointerEvent::Up,nav.x+nav.w*.5f,nav.y+nav.h*.5f);
        check("adaptive_closing_overlay_blocks_click_through",focus.active==2&&surface.focusScope()=="context");
        MSG shortcut{};shortcut.hwnd=window;shortcut.message=WM_SYSKEYDOWN;shortcut.wParam='C';shortcut.lParam=static_cast<LPARAM>((std::uintptr_t{1}<<29)|1);
        const auto closing=contextMotion.frame();const bool reversed=key(shortcut);
        check("adaptive_shortcut_interrupts_close_from_current_frame",reversed&&contextResolved.contextVisible&&contextMotion.frame().clip.w==closing.clip.w);
        shortcut.lParam|=static_cast<LPARAM>(std::uintptr_t{1}<<30);key(shortcut);
        check("adaptive_held_shortcut_does_not_toggle_again",contextResolved.contextVisible);
        visualMotionProbe=false;rebuild();
        settings.contextPinned=false;settings.contextWidthAutomatic=false;settings.contextWidth=390;settings.contextCollapsed=false;narrowContextOpen=false;sizeClient(951,720);
        const float constrained=layout.context.w;
        const auto message=[&](UINT kind,xu::Point point,WPARAM flags=0){SendMessageW(window,kind,flags,MAKELPARAM(static_cast<short>(std::lround(point.x*dpi/96)),static_cast<short>(std::lround(point.y*dpi/96))));};
        const xu::Point split{layout.context.right(),layout.context.y+80};message(WM_LBUTTONDOWN,split);
        check("adaptive_splitter_uses_current_constrained_width",dragging&&constrained<390.f&&std::abs(splitWidth-constrained)<.01f);
        message(WM_MOUSEMOVE,split,MK_LBUTTON);check("adaptive_splitter_first_delta_has_no_jump",std::abs(layout.context.w-constrained)<1.f);
        message(WM_MOUSEMOVE,{split.x-20,split.y},MK_LBUTTON);message(WM_LBUTTONUP,{split.x-20,split.y});
        check("adaptive_manual_drag_updates_preference",!dragging&&!settings.contextWidthAutomatic&&settings.contextWidth<constrained&&std::abs(layout.context.w-settings.contextWidth)<1.f);
        static_cast<em::ContextPanelPreferences&>(settings)={};narrowContextOpen=false;sizeClient(1363,720);views[1].selected.clear();selectSection(1);
        visualMotionProbe=true;const auto before=contextMotion.frame();selectSection(2);
        check("adaptive_section_retarget_starts_from_current_frame",contextMotion.active()&&contextMotion.frame().clip.w==before.clip.w);
        contextMotion.tick(.05f);rebuild();const auto interrupted=contextMotion.frame();selectSection(3);
        check("adaptive_fast_retarget_retains_current_geometry",contextMotion.frame().clip.w==interrupted.clip.w&&contextMotion.frame().layout.workspace.x==interrupted.layout.workspace.x);
        contextMotion.tick(.04f);rebuild();const auto again=contextMotion.frame();selectSection(1);
        check("adaptive_second_retarget_retains_current_geometry",contextMotion.frame().clip.w==again.clip.w);
        contextMotion.finish();pageMotion.finish();zephyrMotion.finish();modalMotion.finish();surface.tick(1.f);rebuild();surface.tick(1.f);rebuild();
        check("adaptive_settled_panel_has_no_motion_timer",!contextMotion.active()&&!animationsActive()&&!motionTimerRunning);
        settings.reducedMotion=true;selectSection(2);check("adaptive_reduced_motion_settles_in_rebuild",!contextMotion.active()&&contextMotion.frame().clip.w==contextResolved.expanded.context.w);settings.reducedMotion=false;
        visualMotionProbe=false;controlledRenderDpi=true;settings.contextPinned=true;
        for(const int scale:std::array<int,5>{100,125,150,175,200}){
            dpi=96.f*static_cast<float>(scale)/100.f;sizeClient(820,680);rebuild();const auto frame=contextMotion.frame();
            check("adaptive_actual_hwnd_dpi_"+std::to_string(scale),frame.clip.right()<=layout.width+.01f&&frame.clip.bottom()<=layout.height+.01f&&layout.workspace.w>=0&&!contextMotion.active()&&paintFrame());
        }
        static_cast<em::ContextPanelPreferences&>(settings)=savedPreferences;views=savedViews;focus.select(savedSection);dpi=savedDpi;
        controlledRenderDpi=savedControlled;visualMotionProbe=savedProbe;narrowContextOpen=savedExplicit;contextRestoreFocusPending=contextOpenFocusPending=false;contextOpenerFocus.clear();sizeClient(savedWidth,savedHeight);save();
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
        // Exercise the app's own HWND routing, not only the portable graph model.
        views[2].selected.clear();rebuild();auto& graph=topologyView.graph();graph.setGrouping("");graph.fit();rebuild();
        auto pointFor=[&](const std::string& id){const auto p=graph.position(id).value();return graph.worldToView(p);};
        auto mouse=[&](UINT kind,xu::Point point,WPARAM flags=0){SendMessageW(window,kind,flags,MAKELPARAM(static_cast<short>(std::lround(point.x*dpi/96)),static_cast<short>(std::lround(point.y*dpi/96))));};
        const auto origin=graph.position("ws-anna").value();auto point=pointFor("ws-anna");mouse(WM_MOUSEMOVE,point);check("topology_hover_does_not_select",views[2].selected.empty());
        mouse(WM_LBUTTONDOWN,point,MK_LBUTTON);mouse(WM_MOUSEMOVE,{point.x+32,point.y+18},MK_LBUTTON);mouse(WM_LBUTTONUP,{point.x+32,point.y+18});
        const auto moved=graph.position("ws-anna").value();check("topology_hwnd_drag_and_atomic_save",std::abs(moved.x-origin.x)>1&&std::abs(moved.y-origin.y)>1&&!topologyView.dirty()&&std::filesystem::is_regular_file(topologyView.layoutFile()));
        em::TopologyView restored(agent.profilePath());std::string restoreError;restored.update(snapshot,"demo:"+snapshot.persona.id,&restoreError);const auto loaded=restored.graph().position("ws-anna");check("topology_user_layout_survives_reload",restoreError.empty()&&loaded&&std::abs(loaded->x-moved.x)<.001f&&std::abs(loaded->y-moved.y)<.001f);
        point=pointFor("ws-anna");const auto anchor=graph.viewToWorld(point);POINT wheelPoint{static_cast<LONG>(std::lround(point.x*dpi/96)),static_cast<LONG>(std::lround(point.y*dpi/96))};ClientToScreen(window,&wheelPoint);SendMessageW(window,WM_MOUSEWHEEL,MAKEWPARAM(0,WHEEL_DELTA),MAKELPARAM(wheelPoint.x,wheelPoint.y));const auto anchored=graph.viewToWorld(point);check("topology_hwnd_cursor_zoom",std::abs(anchor.x-anchored.x)<1.5f&&std::abs(anchor.y-anchored.y)<1.5f);
        graph.fit();rebuild();point=pointFor("ws-anna");const auto canceledPosition=graph.position("ws-anna").value();routeGraphPointer(xu::PointerEvent::Down,point,xu::PointerButton::Left,91);check("topology_foreign_contact_consumed",routeGraphPointer(xu::PointerEvent::Down,point,xu::PointerButton::Left,92)&&graph.gestureActive());routeGraphPointer(xu::PointerEvent::Move,{point.x+24,point.y+12},xu::PointerButton::Left,91);goBack();const auto afterCancel=graph.position("ws-anna").value();check("topology_escape_cancels_touch_owner",!graph.gestureActive()&&std::abs(afterCancel.x-canceledPosition.x)<.001f&&std::abs(afterCancel.y-canceledPosition.y)<.001f);
        toggleTopologyFullscreen();check("topology_fullscreen_hides_entire_navigation_rail",topologyFullscreen&&fullscreen&&layout.rail.w==0&&layout.workspace.x==0&&layout.workspace.w==layout.width);selectDevice("ws-anna");check("topology_fullscreen_device_navigation_restores_shell",!topologyFullscreen&&!fullscreen&&focus.active==1&&layout.rail.w>0);
        focus.select(2);views[2].context="topology";rebuild();toggleTopologyFullscreen();changeRole(em::Role::Employee);check("topology_fullscreen_role_switch_restores_shell",!topologyFullscreen&&!fullscreen&&focus.active==0);changeRole(em::Role::Admin);
        sizeClient(820,680);focus.select(2);views[2].context="topology";narrowContextOpen=false;rebuild();const auto zoomBeforeOverlay=graph.zoom();narrowContextOpen=true;rebuild();check("topology_context_overlay_owns_pointer",rememberedContextOverlay&&contextMotion.visible()&&!graphInputAvailable()&&!routeGraphPointer(xu::PointerEvent::Down,{graphHit.x+10,graphHit.y+10},xu::PointerButton::Left)&&graph.zoom()==zoomBeforeOverlay);narrowContextOpen=false;sizeClient(1280,720);
        focus.select(0);rebuild();surface.setFocus("top-role");roleMenu();MSG escape{};escape.hwnd=window;escape.message=WM_KEYDOWN;escape.wParam=VK_ESCAPE;key(escape);surface.setFocus("top-search");openModal("search");rebuild();key(escape);check("modal_restores_its_own_opener",surface.focusId()=="top-search");
        std::string serviceDevice,serviceId,networkDevice;bool enabled=false;for(const auto& d:snapshot.devices){if(serviceDevice.empty()&&!d.services.empty()&&d.status!="offline"&&core.can("service.toggle",d.id)){serviceDevice=d.id;serviceId=d.services[0].id;enabled=d.services[0].enabled;}if(networkDevice.empty()&&d.status!="offline"&&core.can("network.diagnose",d.id))networkDevice=d.id;}if(!serviceDevice.empty())toggleService(serviceDevice,serviceId);bool toggled=false;for(const auto& d:snapshot.devices)if(d.id==serviceDevice)for(const auto& service:d.services)if(service.id==serviceId)toggled=enabled!=service.enabled;check("service_toggle_exact_state",toggled);check("diagnostics_authorized_target",!networkDevice.empty()&&diagnoseNetwork(networkDevice));
        sizeClient(820,680);focus.select(1);narrowContextOpen=true;rebuild();surface.setFocus("search-1");surface.key(xu::Key::Tab);check("context_overlay_focus_scope",layout.contextOverlay&&surface.focusScope()=="context");toggleZephyr();surface.key(xu::Key::Tab);check("zephyr_focus_scope",surface.focusScope()=="zephyr"&&surface.focusId().starts_with("zephyr"));surface.setFocus("zephyr-close");openModal("search");rebuild();key(escape);check("nested_modal_restores_zephyr_opener",surface.focusScope()=="zephyr"&&surface.focusId()=="zephyr-close");toggleZephyr();check("zephyr_restores_context",narrowContextOpen&&surface.focusScope()=="context");narrowContextOpen=false;sizeClient(1280,720);
        std::int64_t now=1000000000;core=em::Core(em::Mode::Demo,em::Role::Employee,[&now]{return now;});applySnapshot(core.snapshot(),true);auto expiredRequest=execute("session.request","ws-anna");now+=5*60*1000+1;auto consent=execute("session.consent",expiredRequest.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});bool stopped=false;for(const auto& session:snapshot.sessions)if(session.id==expiredRequest.sessionId)stopped=session.status=="stopped";check("failure_snapshot_applies_expiry",!consent.ok&&stopped);
        core=em::Core(em::Mode::Demo,em::Role::Employee);applySnapshot(core.snapshot(),true);auto oldRequest=execute("session.request","ws-anna");execute("session.consent",oldRequest.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});stopAll(false);core=em::Core(em::Mode::Demo,em::Role::Employee);applySnapshot(core.snapshot(),true);auto fresh=execute("session.request","ws-anna");check("new_instance_not_locally_revoked",fresh.ok&&fresh.sessionId==oldRequest.sessionId&&!locallyRevoked(fresh.sessionId));execute("session.consent",fresh.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});core=em::Core(em::Mode::Demo,em::Role::Employee);check("failed_stop_preserves_local_gate",!stopAll(false)&&activeSessions()==0&&stopPending("ws-anna"));applySnapshot(core.snapshot(),true);
        runContextPanelQa(check);
        settings.theme="light";applyTheme();check("daylight_render",paintFrame()&&theme.base.r>.9f);settings.theme="dark";applyTheme();check("obsidian_render",paintFrame()&&theme.base.r<.1f);
        ShowWindow(window,SW_MAXIMIZE);check("maximize",IsZoomed(window));ShowWindow(window,SW_MINIMIZE);check("minimize",IsIconic(window));ShowWindow(window,SW_RESTORE);toggleFullscreen();check("fullscreen",fullscreen&&(GetWindowLongPtrW(window,GWL_STYLE)&WS_CAPTION)==0);toggleFullscreen();check("window_restored",!fullscreen);check("tray_created",agent.trayVisible());check("tray_hide",agent.hideToTray()&&!IsWindowVisible(window));agent.showWindow();check("tray_restore",IsWindowVisible(window));core.setMode(em::Mode::Live);applySnapshot(core.snapshot(),true);check("live_fail_closed",snapshot.devices.empty()&&!snapshot.connected);
        bool passed=std::all_of(checks.begin(),checks.end(),[](const auto& c){return c.second;});const auto diag=graphics.diagnostics();std::ofstream out(std::filesystem::path(w(qaPath)),std::ios::binary);out<<"{\"application\":\"EmergMesh Companion 0.6.0\",\"nativeWindows\":true,\"renderer\":\"ExoUI / Direct3D11 / Direct2D / DirectWrite\",\"adapter\":\""<<escaped(diag.adapter)<<"\",\"hardware\":"<<(diag.hardware?"true":"false")<<",\"dpi\":"<<dpi<<",\"softwareQaAllowed\":"<<(allowSoftwareQa?"true":"false")<<",\"checks\":[";for(size_t i=0;i<checks.size();i++){if(i)out<<',';out<<"{\"name\":\""<<checks[i].first<<"\",\"pass\":"<<(checks[i].second?"true":"false")<<"}";}out<<"],\"passed\":"<<(passed?"true":"false")<<"}\n";out.flush();if(!out.good())passed=false;PostMessageW(window,QaMessage+1,passed?0:2,0);
    }
};
}
int WINAPI wWinMain(HINSTANCE instance,HINSTANCE,PWSTR,int show){
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);const auto com=CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED);if(FAILED(com))return 1;
    int result=1;try{int count{};LPWSTR* args=CommandLineToArgvW(GetCommandLineW(),&count);if(!args)throw std::runtime_error("Command line unavailable");std::filesystem::path profile;std::string qaFile,visualDirectory,benchmarkFile,liveLabEndpoint;bool minimized=false,allowSoftwareQa=false;
        for(int i=1;i<count;i++){const std::wstring_view arg=args[i];if(arg==L"--profile"&&i+1<count)profile=args[++i];else if(arg==L"--self-test"&&i+1<count)qaFile=s(args[++i]);else if(arg==L"--visual-capture"&&i+1<count)visualDirectory=s(args[++i]);else if(arg==L"--live-lab-endpoint"&&i+1<count)liveLabEndpoint=s(args[++i]);else if(arg==L"--benchmark"&&i+1<count)benchmarkFile=s(args[++i]);else if(arg==L"--allow-software-qa")allowSoftwareQa=true;else if(arg==L"--minimized"||arg==L"--autostart")minimized=true;}LocalFree(args);
        if(!liveLabEndpoint.empty()&&(visualDirectory.empty()||!profile.is_absolute()||std::filesystem::exists(profile)||!qaFile.empty()))throw std::runtime_error("Live lab capture requires --visual-capture and a new absolute --profile directory");
        if(profile.empty()){const auto marker=std::filesystem::path(os::executablePath()).parent_path()/L"portable.mode";if(std::filesystem::exists(marker))profile=marker.parent_path()/L"data";}
        Application app(profile);app.instance=instance;app.qa=!qaFile.empty();app.qaPath=qaFile;app.allowSoftwareQa=allowSoftwareQa;app.visual=!visualDirectory.empty();app.visualPath=visualDirectory;app.benchmarkPath=benchmarkFile;app.liveLabEndpoint=liveLabEndpoint;app.quiet=app.qa||app.visual||!benchmarkFile.empty();if(!benchmarkFile.empty()){app.settings.minimizeToTray=false;app.settings.sound=false;app.settings.notifications=false;}
        if(app.initialize(minimized?SW_HIDE:show)){if(minimized)app.agent.hideToTray();MSG message{};while(GetMessageW(&message,nullptr,0,0)>0){if(!app.key(message)){TranslateMessage(&message);DispatchMessageW(&message);}}result=app.processExitCode;}
    }catch(const std::exception& e){MessageBoxW(nullptr,w(e.what()).c_str(),L"EmergMesh Companion",MB_OK|MB_ICONERROR);}CoUninitialize();return result;
}
