// SPDX-License-Identifier: GPL-2.0-only
// EmergMesh native shell. Domain operations stay behind Core/ITransport;
// the platform agent owns only this user's local application integration.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <windowsx.h>
#include <commctrl.h>
#include <commdlg.h>
#include <d2d1.h>
#include <dwrite.h>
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
#include "emergmesh/core.hpp"
#include "emergmesh/platform.hpp"
#include "emergmesh/shared_ui.hpp"

namespace em = emergmesh;
namespace ui = emergmesh::shared;
namespace os = emergmesh::platform;
using ui::Icon;
using ui::Rect;

namespace {
constexpr wchar_t AppClass[] = L"EmergMesh.Native.Companion.040";
constexpr wchar_t PanelClass[] = L"EmergMesh.Native.Zephyr.040";
constexpr wchar_t ContextClass[] = L"EmergMesh.Native.Context.040";
constexpr wchar_t PromptClass[] = L"EmergMesh.Native.Prompt.040";
constexpr int SearchId=1100, InputId=1102, ListId=1200, TextId=1201;
constexpr UINT QaMessage=WM_APP+0x60;
constexpr UINT RefreshMessage=WM_APP+0x62, FaultMessage=WM_APP+0x63, GraphicsMessage=WM_APP+0x64;
constexpr UINT_PTR RefreshTimer=0xE401;
constexpr int EmergencyHotkey=0xE402;
template<class T> void release(T*& value) { if(value){ value->Release();value=nullptr; } }
std::wstring w(std::string_view value) { return os::utf8ToWide(value); }
std::string s(std::wstring_view value) { return os::wideToUtf8(value); }
std::wstring windowText(HWND window) {
    int count=GetWindowTextLengthW(window);std::wstring value(static_cast<size_t>(count)+1,L'\0');
    GetWindowTextW(window,value.data(),count+1);value.resize(count);return value;
}
std::string lower(std::string value) {
    auto wide=w(value);if(!wide.empty())CharLowerBuffW(wide.data(),static_cast<DWORD>(wide.size()));return s(wide);
}
bool matches(const std::string& value,const std::string& query) {return query.empty()||lower(value).find(lower(query))!=std::string::npos;}
bool contains(const std::vector<std::string>& values,const std::string& value) {return std::find(values.begin(),values.end(),value)!=values.end();}
std::string statusName(std::string_view value) {
    static const std::map<std::string,std::string> names={{"online","В сети"},{"offline","Не в сети"},{"warning","Внимание"},{"active","Активен"},{"pending","Ожидает согласия"},{"stopped","Остановлен"},{"declined","Отклонён"},{"open","Открыта"},{"done","Выполнена"},{"in_progress","В работе"},{"approved","Согласовано"},{"rejected","Отклонено"},{"resolved","Закрыта"},{"available","Доступно"},{"busy","Занят"},{"away","Нет на месте"}};
    auto found=names.find(std::string(value));return found==names.end()?std::string(value):found->second;
}
std::string metric(int value,const char* unit="%") {return value<0?"Нет данных":std::to_string(value)+unit;}
D2D1_COLOR_F color(std::uint32_t rgb,float opacity=1) {return D2D1::ColorF(rgb,opacity);}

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

// A modal native dialog. It never uses a browser and never writes entered secrets.
struct Prompt {
    static constexpr int FirstEdit=101,SecondEdit=102;
    HWND window{},owner{},first{},second{};std::wstring title,label1,label2,a,b;
    std::wstring failure;
    bool password{},accepted{},finished{};
    static LRESULT CALLBACK proc(HWND window,UINT message,WPARAM wp,LPARAM lp) {
        auto* self=reinterpret_cast<Prompt*>(GetWindowLongPtrW(window,GWLP_USERDATA));
        if(message==WM_NCCREATE){self=static_cast<Prompt*>(reinterpret_cast<CREATESTRUCTW*>(lp)->lpCreateParams);self->window=window;SetWindowLongPtrW(window,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(self));}
        if(!self)return DefWindowProcW(window,message,wp,lp);
        try {
        if(message==WM_COMMAND&&HIWORD(wp)==BN_CLICKED){
            const int id=LOWORD(wp);const HWND source=reinterpret_cast<HWND>(lp);
            if((id==IDOK||id==IDCANCEL)&&(!source||source==GetDlgItem(window,id))){
                if(id==IDOK){self->a=windowText(self->first);if(self->second)self->b=windowText(self->second);self->accepted=true;}
                DestroyWindow(window);return 0;
            }
        }
        if(message==WM_CLOSE){DestroyWindow(window);return 0;}
        if(message==WM_DESTROY){self->finished=true;return 0;}
        return DefWindowProcW(window,message,wp,lp);
        }catch(...){self->accepted=false;self->failure=L"Не удалось прочитать данные диалога. Изменения не сохранены.";DestroyWindow(window);return 0;}
    }
    bool run(HWND parent,std::wstring heading,std::wstring l1,std::wstring l2={},bool secret=false,std::function<void(Prompt&)> onShown={}) {
        owner=parent;title=std::move(heading);label1=std::move(l1);label2=std::move(l2);password=secret;
        static bool registered=false;if(!registered){WNDCLASSEXW wc{sizeof(wc)};wc.lpfnWndProc=proc;wc.hInstance=GetModuleHandleW(nullptr);wc.lpszClassName=PromptClass;wc.hCursor=LoadCursorW(nullptr,IDC_ARROW);wc.hbrBackground=reinterpret_cast<HBRUSH>(COLOR_WINDOW+1);if(!RegisterClassExW(&wc)&&GetLastError()!=ERROR_CLASS_ALREADY_EXISTS)return false;registered=true;}
        const float scale=os::dpiForWindow(parent)/96.f;auto px=[&](int n){return static_cast<int>(std::lround(n*scale));};
        RECT parentRect{};GetWindowRect(parent,&parentRect);
        MONITORINFO monitor{sizeof(monitor)};GetMonitorInfoW(MonitorFromWindow(parent,MONITOR_DEFAULTTONEAREST),&monitor);os::WindowPlacement requested{true,parentRect.left+px(120),parentRect.top+px(100),px(500),px(label2.empty()?195:280),os::dpiForWindow(parent),false};const auto safe=os::clampWindowPlacement(requested,monitor.rcWork,requested.dpi);
        window=CreateWindowExW(WS_EX_DLGMODALFRAME,PromptClass,title.c_str(),WS_POPUP|WS_CAPTION|WS_SYSMENU,safe.x,safe.y,safe.width,safe.height,parent,nullptr,GetModuleHandleW(nullptr),this);
        if(!window)return false;
        HFONT font=CreateFontW(-px(14),0,0,0,FW_NORMAL,FALSE,FALSE,FALSE,DEFAULT_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,L"Segoe UI");
        auto control=[&](const wchar_t* type,const std::wstring& text,DWORD style,int x,int y,int width,int height,int id){HWND child=CreateWindowExW(type==std::wstring_view(L"EDIT")?WS_EX_CLIENTEDGE:0,type,text.c_str(),WS_CHILD|WS_VISIBLE|style,px(x),px(y),px(width),px(height),window,reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)),GetModuleHandleW(nullptr),nullptr);SendMessageW(child,WM_SETFONT,reinterpret_cast<WPARAM>(font),TRUE);return child;};
        control(L"STATIC",label1,0,20,18,450,24,0);first=control(L"EDIT",a,WS_TABSTOP|ES_AUTOHSCROLL,20,45,450,30,FirstEdit);
        SendMessageW(first,EM_SETLIMITTEXT,512,0);
        int bottom=label2.empty()?95:180;
        if(!label2.empty()){control(L"STATIC",label2,0,20,91,450,24,0);second=control(L"EDIT",b,WS_TABSTOP|ES_AUTOHSCROLL|(password?ES_PASSWORD:0),20,120,450,30,SecondEdit);SendMessageW(second,EM_SETLIMITTEXT,4096,0);}
        control(L"BUTTON",L"Отмена",WS_TABSTOP|BS_PUSHBUTTON,260,bottom,100,32,IDCANCEL);
        control(L"BUTTON",L"Сохранить",WS_TABSTOP|BS_DEFPUSHBUTTON,370,bottom,100,32,IDOK);
        if(!first||(!label2.empty()&&!second)||!GetDlgItem(window,IDOK)||!GetDlgItem(window,IDCANCEL)){DestroyWindow(window);DeleteObject(font);return false;}
        const bool ownerEnabled=IsWindowEnabled(owner)!=FALSE;EnableWindow(owner,FALSE);ShowWindow(window,SW_SHOW);SetFocus(first);MSG message{};
        if(onShown&&IsWindow(window)){try{onShown(*this);}catch(...){accepted=false;failure=L"Не удалось завершить действие диалога.";DestroyWindow(window);}}
        while(!finished){const auto status=GetMessageW(&message,nullptr,0,0);if(status<=0){accepted=false;if(IsWindow(window))DestroyWindow(window);if(status==0)PostQuitMessage(static_cast<int>(message.wParam));else failure=L"Не удалось обработать сообщения диалога.";break;}if(!IsDialogMessageW(window,&message)){TranslateMessage(&message);DispatchMessageW(&message);}}
        if(IsWindow(owner)){EnableWindow(owner,ownerEnabled);SetForegroundWindow(owner);}DeleteObject(font);if(!failure.empty())MessageBoxW(owner,failure.c_str(),L"EmergMesh Companion",MB_OK|MB_ICONERROR);return accepted;
    }
    ~Prompt(){if(password&&!b.empty())SecureZeroMemory(b.data(),b.size()*sizeof(wchar_t));}
};

struct TextRun {Rect rect;std::wstring value;float size{14};std::uint32_t color{};bool bold{};};
struct Shape {Rect rect;std::uint32_t color{};bool outline{};};
struct Line {float x1{},y1{},x2{},y2{};std::uint32_t color{};float width{1};};
struct Glyph {Rect rect;Icon icon;std::uint32_t color{};};
struct Scene {std::vector<TextRun> texts;std::vector<Shape> shapes;std::vector<Line> lines;std::vector<Glyph> glyphs;void clear(){texts.clear();shapes.clear();lines.clear();glyphs.clear();}};
struct Button {HWND window{};Rect rect;std::wstring label;Icon icon{Icon::Count};bool selected{},nav{},iconOnly{},used{},enabled{true};bool panel{};};
struct View {std::string context="overview",selected,tab="overview",query;int sortColumn{};bool ascending{true};int contextScroll{};};
struct TableRow {std::string id;std::vector<std::string> cells;};

class Application {
public:
    HINSTANCE instance{};HWND window{},panel{},contextPanel{},search{},input{},list{},textBox{},overlayReturnFocus{};HFONT font{};
    em::Core core;em::Snapshot snapshot;os::Agent agent;os::Settings settings;
    ID2D1Factory* factory{};ID2D1DCRenderTarget* target{};ID2D1SolidColorBrush* brush{};IDWriteFactory* writeFactory{};
    ui::IconPainter icons;ui::Navigation navigation;ui::FocusModel focus;ui::Layout layout;ui::Theme theme{};
    std::array<View,5> views{};std::map<int,Button> buttons;std::map<int,std::function<void()>> actions;
    Scene scene,panelScene,contextScene;std::vector<TableRow> tableRows;std::vector<std::string> tableColumns;std::function<void(const std::string&)> activateRow;
    std::map<std::string,std::string> terminalHistory;std::vector<em::FileEntry> currentFiles;
    std::set<std::string> readNotifications;std::set<std::string> locallyStopped,pendingStops;
    std::string organizationFilter,filesPath="/workspace",filePreview,banner,qaPath;
    std::string tableSelected,tableKey;std::map<std::string,std::string> tableSelections;std::map<std::string,int> tableScrolls;
    std::map<std::string,std::wstring> terminalDrafts;std::string terminalInputKey;
    int nextId{2000},processExitCode{};bool building{},buildingPanel{},buildingContext{},zephyr{},narrowContextOpen{},fullscreen{},exitRequested{},dragging{},qa{},quiet{};
    bool searchUsed{},inputUsed{},listUsed{},textUsed{},uiFaulted{},faultQueued{},recoveringFault{},graphicsQueued{},hotkeyRegistered{};
    float dpi{96},splitStart{},splitWidth{};WINDOWPLACEMENT previousPlacement{sizeof(WINDOWPLACEMENT)};LONG_PTR previousStyle{};std::uint64_t commandNumber{};
    std::wstring startupProfile;

    explicit Application(std::filesystem::path profile):agent(std::move(profile)){
        settings=agent.loadSettings(&banner);settings.contextWidth=std::clamp(settings.contextWidth,210,360);
        views[1].context="all";views[4].context="general";
        em::Role role=em::Role::Admin;if(settings.role=="manager")role=em::Role::Manager;else if(settings.role=="lead")role=em::Role::Lead;else if(settings.role=="employee")role=em::Role::Employee;
        core.setRole(role);core.setMode(settings.mode=="live"?em::Mode::Live:em::Mode::Demo);snapshot=core.snapshot();
    }
    ~Application(){if(hotkeyRegistered)UnregisterHotKey(window,EmergencyHotkey);agent.shutdown();for(auto& [id,b]:buttons)if(IsWindow(b.window))DestroyWindow(b.window);icons.reset();release(brush);release(target);release(writeFactory);release(factory);if(font)DeleteObject(font);}
    View& view(){return views[focus.active];}
    bool isDemo() const{return snapshot.mode==em::Mode::Demo;}
    bool org(const em::Resource& value) const{return organizationFilter.empty()||value.organizationId==organizationFilter;}
    const em::Device* device() const{for(const auto& item:snapshot.devices)if(item.id==views[1].selected)return &item;return nullptr;}
    const em::Person* person() const{for(const auto& item:snapshot.people)if(item.id==views[3].selected)return &item;return nullptr;}
    std::string revocationKey(const std::string& id) const{return snapshot.instanceId+":"+id;}
    bool locallyRevoked(const std::string& id) const{return uiFaulted||locallyStopped.contains(revocationKey(id));}
    bool stopPending(const std::string& deviceId) const{return pendingStops.contains(revocationKey(deviceId));}
    int activeSessions() const{int n=0;for(const auto& item:snapshot.sessions)if(item.status=="active"&&!locallyRevoked(item.id))++n;return n;}
    bool stoppableSessions() const{for(const auto& item:snapshot.sessions)if((item.status=="active"||item.status=="pending")&&contains(item.allowedActions,"session.stop"))return true;return false;}
    bool applySnapshot(em::Snapshot incoming,bool allowNewInstance=false){
        if(!em::snapshotMayReplace(snapshot,incoming,allowNewInstance))return false;
        const bool changed=incoming.instanceId!=snapshot.instanceId||incoming.revision!=snapshot.revision||incoming.persona.id!=snapshot.persona.id||incoming.connected!=snapshot.connected||incoming.mode!=snapshot.mode;
        if(!changed)return false;
        if(incoming.instanceId!=snapshot.instanceId){locallyStopped.clear();pendingStops.clear();terminalHistory.clear();terminalDrafts.clear();terminalInputKey.clear();readNotifications.clear();filePreview.clear();tableSelections.clear();tableScrolls.clear();tableKey.clear();tableSelected.clear();if(input)SetWindowTextW(input,L"");}
        snapshot=std::move(incoming);return true;
    }
    void refreshSnapshot(){if(building||qa||exitRequested||uiFaulted||!IsWindowEnabled(window))return;if(applySnapshot(core.snapshot()))rebuild();}
    void recordFault(const char* detail) noexcept {
        uiFaulted=true;building=buildingPanel=buildingContext=false;
        try{for(const auto& item:snapshot.sessions)if(item.status=="active"||item.status=="pending")locallyStopped.insert(revocationKey(item.id));banner="Ошибка интерфейса. Локальный доступ к сеансам заблокирован; операция не подтверждена.";if(detail){std::string message(detail);if(message.size()<240){(void)w(message);banner+=" "+message;}}}catch(...){}
        if(window&&!faultQueued&&!recoveringFault){faultQueued=true;PostMessageW(window,FaultMessage,0,0);}
    }
    static LRESULT CALLBACK proc(HWND hwnd,UINT message,WPARAM wp,LPARAM lp){
        auto* app=reinterpret_cast<Application*>(GetWindowLongPtrW(hwnd,GWLP_USERDATA));
        if(message==WM_NCCREATE){app=static_cast<Application*>(reinterpret_cast<CREATESTRUCTW*>(lp)->lpCreateParams);SetWindowLongPtrW(hwnd,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(app));}
        if(!app)return DefWindowProcW(hwnd,message,wp,lp);
        try{return app->handle(hwnd,message,wp,lp);}catch(const std::exception& error){app->recordFault(error.what());return 0;}catch(...){app->recordFault(nullptr);return 0;}
    }
    bool createGraphics(){
        release(brush);release(target);auto prop=D2D1::RenderTargetProperties(D2D1_RENDER_TARGET_TYPE_DEFAULT,D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM,D2D1_ALPHA_MODE_IGNORE));
        HRESULT hr=factory->CreateDCRenderTarget(&prop,&target);if(FAILED(hr)){prop.type=D2D1_RENDER_TARGET_TYPE_SOFTWARE;hr=factory->CreateDCRenderTarget(&prop,&target);}if(FAILED(hr))return false;
        if(FAILED(target->CreateSolidColorBrush(color(0xffffff),&brush))){release(target);return false;}return true;
    }
    void finishDrawing(HRESULT result){if(result==D2DERR_RECREATE_TARGET&&!graphicsQueued){graphicsQueued=true;PostMessageW(window,GraphicsMessage,0,0);}}
    bool initialize(int show){
        INITCOMMONCONTROLSEX cc{sizeof(cc),ICC_LISTVIEW_CLASSES|ICC_STANDARD_CLASSES};InitCommonControlsEx(&cc);
        HRESULT hr=D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED,&factory);if(FAILED(hr))return false;
        hr=DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED,__uuidof(IDWriteFactory),reinterpret_cast<IUnknown**>(&writeFactory));if(FAILED(hr))return false;
        if(!createGraphics()||FAILED(icons.initialize(factory)))return false;
        WNDCLASSEXW wc{sizeof(wc)};wc.hInstance=instance;wc.lpfnWndProc=proc;wc.lpszClassName=AppClass;wc.hCursor=LoadCursorW(nullptr,IDC_ARROW);wc.hIcon=LoadIconW(instance,MAKEINTRESOURCEW(101));if(!wc.hIcon)wc.hIcon=LoadIconW(nullptr,IDI_APPLICATION);wc.hIconSm=wc.hIcon;RegisterClassExW(&wc);
        wc.lpszClassName=PanelClass;RegisterClassExW(&wc);
        wc.lpszClassName=ContextClass;RegisterClassExW(&wc);
        window=CreateWindowExW(0,AppClass,L"EmergMesh Companion",WS_OVERLAPPEDWINDOW|WS_CLIPCHILDREN,CW_USEDEFAULT,CW_USEDEFAULT,1360,900,nullptr,nullptr,instance,this);if(!window)return false;
        dpi=static_cast<float>(os::dpiForWindow(window));setFont();
        panel=CreateWindowExW(WS_EX_CONTROLPARENT,PanelClass,L"Zephyr",WS_CHILD|WS_CLIPCHILDREN|WS_CLIPSIBLINGS,0,0,1,1,window,nullptr,instance,this);
        contextPanel=CreateWindowExW(WS_EX_CONTROLPARENT,ContextClass,L"Контекст раздела",WS_CHILD|WS_CLIPCHILDREN|WS_CLIPSIBLINGS,0,0,1,1,window,nullptr,instance,this);if(!panel||!contextPanel)return false;
        std::string error;agent.initialize(window,instance,wc.hIcon,{[this]{agent.showWindow();},[this]{agent.showWindow();toggleZephyr();},[this]{quit();}},&error);agent.setPreferences(settings);
        if(!error.empty())banner=error;
        const auto initialPlacement=settings.windowplacement.valid?settings.windowplacement:os::captureWindowPlacement(window);const bool restored=os::restoreWindowPlacement(window,initialPlacement);applyTheme();ShowWindow(window,restored&&initialPlacement.maximized?SW_SHOWMAXIMIZED:show);UpdateWindow(window);rebuild();SetTimer(window,RefreshTimer,1000,nullptr);
        hotkeyRegistered=RegisterHotKey(window,EmergencyHotkey,MOD_CONTROL|MOD_ALT|MOD_NOREPEAT,'Q')!=FALSE;
        if(qa)PostMessageW(window,QaMessage,0,0);return true;
    }
    void setFont(){if(font)DeleteObject(font);font=CreateFontW(-static_cast<int>(14*dpi/96.f),0,0,0,FW_NORMAL,FALSE,FALSE,FALSE,DEFAULT_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,L"Segoe UI");for(HWND h:{search,input,list,textBox})if(h)SendMessageW(h,WM_SETFONT,reinterpret_cast<WPARAM>(font),TRUE);}
    void applyTheme(){theme=ui::colors(settings.theme=="light"?1:0);BOOL dark=settings.theme!="light";DwmSetWindowAttribute(window,20,&dark,sizeof(dark));agent.setPreferences(settings);rebuild();}
    void save(){std::string error;if(!agent.saveSettings(settings,&error)&&!error.empty())banner=error;}
    bool commitSettings(os::Settings candidate){std::string error;if(!agent.saveSettings(candidate,&error)){banner=error.empty()?"Настройки не сохранены":error;rebuild();return false;}settings=std::move(candidate);agent.setPreferences(settings);return true;}
    void say(std::string value,bool notify=false){banner=std::move(value);if(notify&&!quiet)agent.notify("EmergMesh Companion",banner);if(!quiet)agent.playTone(os::Tone::Complete);rebuild();}
    em::Result execute(std::string action,std::string id={},std::map<std::string,std::string> data={},std::optional<std::uint64_t> version={}){
        em::Command command{std::move(action),std::move(id),std::move(data)};command.expectedInstanceId=snapshot.instanceId;command.expectedVersion=version;
        command.requestId="native-"+std::to_string(GetCurrentProcessId())+"-"+std::to_string(GetTickCount64())+"-"+std::to_string(++commandNumber);
        auto result=core.execute(command);applySnapshot(result.snapshot);
        if(!result.message.empty())banner=result.message;else if(!result.ok)banner=result.error;
        if(!quiet&&!banner.empty())agent.notify("EmergMesh Companion",banner,result.ok?os::NotificationKind::Info:os::NotificationKind::Error);
        return result;
    }
    void selectSection(size_t index){if(index>=5)return;if(fullscreen)toggleFullscreen();focus.select(index);navigation.open(static_cast<ui::Root>(index));narrowContextOpen=false;if(!quiet)agent.playTone();rebuild();}
    void selectContext(const std::string& context){view().context=context;view().selected.clear();view().query.clear();view().sortColumn=0;filePreview.clear();if(layout.context_overlay)narrowContextOpen=false;rebuild();}
    void selectDevice(const std::string& id){views[1].selected=id;views[1].tab="overview";focus.select(1);navigation.open(ui::Root::Devices);filePreview.clear();filesPath="/workspace";narrowContextOpen=false;rebuild();}
    void toggleZephyr(){if(!zephyr)overlayReturnFocus=GetFocus();zephyr=!zephyr;rebuild();if(zephyr){auto found=buttons.find(900);if(found!=buttons.end())SetFocus(found->second.window);}else if(overlayReturnFocus&&IsWindow(overlayReturnFocus)&&IsWindowVisible(overlayReturnFocus)&&IsWindowEnabled(overlayReturnFocus)&&(!activeOverlay()||IsChild(activeOverlay(),overlayReturnFocus)))SetFocus(overlayReturnFocus);else if(activeOverlay())constrainFocus();else SetFocus(buttons[static_cast<int>(100+focus.active)].window);}
    bool stopAll(bool announce=true){
        std::set<std::string> devices;for(const auto& item:snapshot.sessions)if((item.status=="active"||item.status=="pending")&&contains(item.allowedActions,"session.stop")){devices.insert(item.deviceId);locallyStopped.insert(revocationKey(item.id));pendingStops.insert(revocationKey(item.deviceId));}
        if(!exitRequested)rebuild();std::string failure;for(const auto& id:devices){auto result=execute("session.stop",id,{{"local","true"}});if(result.ok)pendingStops.erase(revocationKey(id));else if(failure.empty())failure=result.message.empty()?result.error:result.message;}
        if(announce){if(!failure.empty())say("Локальный доступ прекращён. Сервис не подтвердил остановку: "+failure,true);else say(devices.empty()?"Нет доступных сеансов для остановки":"Остановка подтверждена моделью. Новое подключение требует нового согласия.",true);}return failure.empty();
    }
    void stopDevice(const std::string& id){for(const auto& item:snapshot.sessions)if(item.deviceId==id)locallyStopped.insert(revocationKey(item.id));pendingStops.insert(revocationKey(id));rebuild();auto result=execute("session.stop",id,{{"local","true"}});if(result.ok)pendingStops.erase(revocationKey(id));else banner="Локальный доступ прекращён. Сервис не подтвердил остановку: "+result.message;rebuild();}
    void quit(){exitRequested=true;KillTimer(window,RefreshTimer);stopAll(false);if(fullscreen)toggleFullscreen();settings.windowplacement=os::captureWindowPlacement(window);save();agent.shutdown();DestroyWindow(window);}
    void toggleFullscreen(){if(!fullscreen){previousStyle=GetWindowLongPtrW(window,GWL_STYLE);GetWindowPlacement(window,&previousPlacement);MONITORINFO info{sizeof(info)};GetMonitorInfoW(MonitorFromWindow(window,MONITOR_DEFAULTTONEAREST),&info);SetWindowLongPtrW(window,GWL_STYLE,previousStyle&~WS_OVERLAPPEDWINDOW);SetWindowPos(window,HWND_TOP,info.rcMonitor.left,info.rcMonitor.top,info.rcMonitor.right-info.rcMonitor.left,info.rcMonitor.bottom-info.rcMonitor.top,SWP_FRAMECHANGED);fullscreen=true;}else{SetWindowLongPtrW(window,GWL_STYLE,previousStyle);SetWindowPlacement(window,&previousPlacement);SetWindowPos(window,nullptr,0,0,0,0,SWP_NOMOVE|SWP_NOSIZE|SWP_NOZORDER|SWP_FRAMECHANGED);fullscreen=false;}rebuild();}

    Rect local(Rect rect) const{if(buildingPanel){rect.x-=layout.zephyr.x;rect.y-=layout.zephyr.y;}else if(buildingContext){rect.x-=layout.context.x;rect.y-=layout.context.y;}return rect;}
    Scene& currentScene(){return buildingPanel?panelScene:buildingContext?contextScene:scene;}
    void label(std::string value,Rect rect,float size=14,bool bold=false,std::uint32_t rgb=0){currentScene().texts.push_back({local(rect),w(value),size,rgb?rgb:theme.text,bold});}
    void shape(Rect rect,std::uint32_t rgb,bool outline=false){currentScene().shapes.push_back({local(rect),rgb,outline});}
    void line(float x1,float y1,float x2,float y2,std::uint32_t rgb,float width=1){const auto a=local({x1,y1,0,0}),b=local({x2,y2,0,0});currentScene().lines.push_back({a.x,a.y,b.x,b.y,rgb,width});}
    void glyph(Icon icon,Rect rect,std::uint32_t rgb=0){currentScene().glyphs.push_back({local(rect),icon,rgb?rgb:theme.text});}
    HWND button(int id,std::string title,Rect rect,std::function<void()> action,Icon icon=Icon::Count,bool selected=false,bool nav=false,bool iconOnly=false,bool enabled=true){
        auto& control=buttons[id];const HWND parent=buildingPanel?panel:buildingContext?contextPanel:window;
        if(!control.window||GetParent(control.window)!=parent){if(control.window)DestroyWindow(control.window);control.window=CreateWindowExW(0,L"BUTTON",L"",WS_CHILD|WS_TABSTOP|BS_OWNERDRAW|WS_CLIPSIBLINGS,0,0,0,0,parent,reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)),instance,nullptr);}
        control.rect=local(rect);control.label=w(title);control.icon=icon;control.selected=selected;control.nav=nav;control.iconOnly=iconOnly;control.used=true;control.enabled=enabled;control.panel=buildingPanel;actions[id]=std::move(action);
        SetWindowTextW(control.window,control.label.c_str());auto r=control.rect;float scale=dpi/96.f;SetWindowPos(control.window,nullptr,std::lround(r.x*scale),std::lround(r.y*scale),std::max(1l,std::lround(r.w*scale)),std::max(1l,std::lround(r.h*scale)),SWP_NOZORDER|SWP_NOACTIVATE);EnableWindow(control.window,enabled);ShowWindow(control.window,SW_SHOW);InvalidateRect(control.window,nullptr,FALSE);return control.window;
    }
    HWND button(std::string title,Rect rect,std::function<void()> action,Icon icon=Icon::Count,bool selected=false,bool enabled=true){return button(nextId++,std::move(title),rect,std::move(action),icon,selected,false,false,enabled);}
    void place(HWND handle,Rect rect){rect=local(rect);float scale=dpi/96.f;SetWindowPos(handle,nullptr,std::lround(rect.x*scale),std::lround(rect.y*scale),std::max(1l,std::lround(rect.w*scale)),std::max(1l,std::lround(rect.h*scale)),SWP_NOZORDER|SWP_NOACTIVATE);ShowWindow(handle,SW_SHOW);}
    void ensureSearch(Rect rect){searchUsed=true;const HWND parent=buildingContext?contextPanel:window;if(!search){search=CreateWindowExW(WS_EX_CLIENTEDGE,L"EDIT",L"",WS_CHILD|WS_TABSTOP|WS_CLIPSIBLINGS|ES_AUTOHSCROLL,0,0,0,0,parent,reinterpret_cast<HMENU>(SearchId),instance,nullptr);SendMessageW(search,EM_SETCUEBANNER,TRUE,reinterpret_cast<LPARAM>(L"Поиск в разделе…"));SendMessageW(search,EM_SETLIMITTEXT,256,0);SendMessageW(search,WM_SETFONT,reinterpret_cast<WPARAM>(font),TRUE);}else if(GetParent(search)!=parent)SetParent(search,parent);if(s(windowText(search))!=view().query)SetWindowTextW(search,w(view().query).c_str());place(search,rect);}
    void ensureInput(Rect rect,const wchar_t* placeholder=L"Введите команду, например help") {inputUsed=true;if(!input){input=CreateWindowExW(WS_EX_CLIENTEDGE,L"EDIT",L"",WS_CHILD|WS_TABSTOP|ES_AUTOHSCROLL,0,0,0,0,window,reinterpret_cast<HMENU>(InputId),instance,nullptr);SendMessageW(input,EM_SETLIMITTEXT,4096,0);SendMessageW(input,WM_SETFONT,reinterpret_cast<WPARAM>(font),TRUE);}const std::string key=snapshot.persona.id+":"+views[1].selected;if(key!=terminalInputKey){if(!terminalInputKey.empty())terminalDrafts[terminalInputKey]=windowText(input);terminalInputKey=key;SetWindowTextW(input,terminalDrafts[key].c_str());}SendMessageW(input,EM_SETCUEBANNER,TRUE,reinterpret_cast<LPARAM>(placeholder));place(input,rect);}
    void text(std::string value,Rect rect){textUsed=true;if(!textBox){textBox=CreateWindowExW(WS_EX_CLIENTEDGE,L"EDIT",L"",WS_CHILD|WS_TABSTOP|WS_VSCROLL|ES_MULTILINE|ES_READONLY|ES_AUTOVSCROLL,0,0,0,0,window,reinterpret_cast<HMENU>(TextId),instance,nullptr);SendMessageW(textBox,WM_SETFONT,reinterpret_cast<WPARAM>(font),TRUE);}auto content=w(value);if(windowText(textBox)!=content)SetWindowTextW(textBox,content.c_str());place(textBox,rect);}
    void table(std::vector<std::string> columns,std::vector<TableRow> rows,Rect rect,std::function<void(const std::string&)> activate={}){
        listUsed=true;tableColumns=columns;activateRow=std::move(activate);if(list&&!tableKey.empty())tableScrolls[tableKey]=ListView_GetTopIndex(list);
        const auto key=std::to_string(focus.active)+":"+view().context+":"+view().selected+":"+view().tab;
        if(key!=tableKey){tableKey=key;tableSelected=tableSelections[key];}
        if(!list){list=CreateWindowExW(0,WC_LISTVIEWW,L"",WS_CHILD|WS_TABSTOP|WS_VSCROLL|LVS_REPORT|LVS_SINGLESEL|LVS_SHOWSELALWAYS|WS_CLIPSIBLINGS,0,0,0,0,window,reinterpret_cast<HMENU>(ListId),instance,nullptr);ListView_SetExtendedListViewStyle(list,LVS_EX_FULLROWSELECT|LVS_EX_DOUBLEBUFFER|LVS_EX_INFOTIP);SendMessageW(list,WM_SETFONT,reinterpret_cast<WPARAM>(font),TRUE);}
        int sort=std::clamp(view().sortColumn,0,static_cast<int>(columns.size())-1);bool asc=view().ascending;
        std::stable_sort(rows.begin(),rows.end(),[&](const auto& a,const auto& b){auto av=sort<static_cast<int>(a.cells.size())?lower(a.cells[sort]):"",bv=sort<static_cast<int>(b.cells.size())?lower(b.cells[sort]):"";if(av==bv)return a.id<b.id;return asc?av<bv:av>bv;});tableRows=std::move(rows);
        SendMessageW(list,WM_SETREDRAW,FALSE,0);ListView_DeleteAllItems(list);while(ListView_DeleteColumn(list,0)){}
        for(size_t i=0;i<columns.size();++i){auto heading=w(columns[i]);LVCOLUMNW col{};col.mask=LVCF_TEXT|LVCF_WIDTH;col.pszText=heading.data();float width=columns.size()==1?rect.w-8:(i==0?rect.w*.42f:(rect.w*.58f)/(columns.size()-1));col.cx=std::max(65,static_cast<int>(width*dpi/96.f));ListView_InsertColumn(list,static_cast<int>(i),&col);}
        int index=0;for(const auto& row:tableRows){for(size_t col=0;col<columns.size();++col){auto content=w(col<row.cells.size()?row.cells[col]:"");if(col==0){LVITEMW item{};item.mask=LVIF_TEXT|LVIF_PARAM;item.iItem=index;item.pszText=content.data();item.lParam=index;ListView_InsertItem(list,&item);}else ListView_SetItemText(list,index,static_cast<int>(col),content.data());}if(row.id==tableSelected)ListView_SetItemState(list,index,LVIS_SELECTED|LVIS_FOCUSED,LVIS_SELECTED|LVIS_FOCUSED);++index;}
        const int top=std::clamp(tableScrolls[key],0,std::max(0,index-1));RECT firstRow{};if(index&&top&&ListView_GetItemRect(list,0,&firstRow,LVIR_BOUNDS))ListView_Scroll(list,0,top*(firstRow.bottom-firstRow.top));
        auto rgb=[](std::uint32_t c){return RGB((c>>16)&255,(c>>8)&255,c&255);};ListView_SetBkColor(list,rgb(theme.base));ListView_SetTextBkColor(list,rgb(theme.base));ListView_SetTextColor(list,rgb(theme.text));SendMessageW(list,WM_SETREDRAW,TRUE,0);place(list,rect);InvalidateRect(list,nullptr,TRUE);
    }
    std::string selectedRow() const{if(!list)return {};int index=ListView_GetNextItem(list,-1,LVNI_SELECTED);return index>=0&&index<static_cast<int>(tableRows.size())?tableRows[index].id:std::string{};}
    Rect body(float header=112) const{auto r=layout.workspace;r.x+=24;r.w=std::max(1.f,r.w-48);r.y+=header;r.h=std::max(1.f,r.h-header-24);return r;}
    void heading(std::string title,std::string subtitle){auto r=layout.workspace;label(std::move(title),{r.x+24,r.y+25,r.w-48,34},24,true);label(std::move(subtitle),{r.x+24,r.y+66,r.w-48,24},13,false,theme.muted);line(r.x+24,r.y+99,r.right()-24,r.y+99,theme.border);}
    std::vector<const em::Device*> visibleDevices() const{std::vector<const em::Device*> result;for(const auto& d:snapshot.devices){if(!org(d)||!matches(d.name+" "+d.platform+" "+d.kind,views[1].query))continue;const auto& context=views[1].context;if(context=="mine"&&d.ownerId!=snapshot.persona.id)continue;if(context!="all"&&context!="mine"&&context!="groups"&&context!=d.kind)continue;result.push_back(&d);}return result;}
    std::vector<TableRow> deviceRows(const std::vector<const em::Device*>& devices){std::vector<TableRow> rows;for(auto* d:devices)rows.push_back({d->id,{d->name,d->platform,statusName(d->status),metric(d->cpu),metric(d->latency," мс")}});return rows;}
    void context(){
        auto r=layout.context;if(r.w<1||focus.active==0)return;buildingContext=true;shape(r,theme.surface);label(s(ui::roots()[focus.active].label_ru),{r.x+18,r.y+18,r.w-54,24},18,true);
        button(111,"Свернуть контекстную панель",{r.right()-40,r.y+12,32,32},[this]{if(layout.context_overlay)narrowContextOpen=false;else{settings.contextCollapsed=true;save();}rebuild();},Icon::ChevronLeft,false,false,true);
        ensureSearch({r.x+14,r.y+56,r.w-28,32});float y=r.y+105;std::vector<std::pair<std::string,std::string>> items;
        if(focus.active==1)items={{"all","Все устройства"},{"mine","Мои устройства"},{"workstation","Рабочие компьютеры"},{"server","Серверы"},{"vm","Виртуальные машины"},{"container","Контейнеры"},{"mobile","Мобильные устройства"},{"groups","Группы устройств"}};
        if(focus.active==2)items={{"overview","Обзор сети"},{"nodes","Узлы"},{"topology","Топология"},{"connections","Соединения"},{"vpn","VPN"},{"resources","Сетевые ресурсы"},{"diagnostics","Диагностика"},{"policies","Политики доступа"}};
        if(focus.active==3)items={{"overview","Обзор организации"},{"people","Сотрудники"},{"tasks","Рабочие задачи"},{"schedule","Расписание"},{"requests","Заявки"},{"reports","Отчёты"},{"permissions","Роли и разрешения"}};
        if(focus.active==4)items={{"general","Общие"},{"profile","Профиль"},{"appearance","Оформление"},{"sound","Звуки"},{"shortcuts","Горячие клавиши"},{"notifications","Уведомления"},{"security","Безопасность"},{"permissions","Разрешения"},{"policies","Политики"},{"integrations","Интеграции"},{"plugins","Плагины"},{"updates","Обновления"},{"diagnostics","Диагностика"},{"zephyr","Zephyr"},{"about","О приложении"}};
        int index=0;for(const auto& item:items){if(focus.active==4&&!matches(item.second,view().query))continue;if(index++<view().contextScroll)continue;if(y+36>r.bottom()-60)break;button(item.second,{r.x+8,y,r.w-16,35},[this,key=item.first]{selectContext(key);},focus.active==4?Icon::Settings:Icon::Folder,view().context==item.first);y+=37;}
        if(view().contextScroll>0)button("Выше",{r.x+8,r.bottom()-58,80,28},[this]{view().contextScroll=std::max(0,view().contextScroll-3);rebuild();},Icon::ChevronUp);
        const int totalItems=static_cast<int>(std::count_if(items.begin(),items.end(),[&](const auto& item){return focus.active!=4||matches(item.second,view().query);}));if(y+36>r.bottom()-60&&view().contextScroll+1<totalItems)button("Ниже",{r.right()-90,r.bottom()-58,80,28},[this,limit=std::max(0,totalItems-1)]{view().contextScroll=std::min(view().contextScroll+3,limit);rebuild();},Icon::ChevronDown);
        if(focus.active==1&&y+80<r.bottom()-65){y+=15;label("УСТРОЙСТВА",{r.x+16,y,r.w-24,20},11,false,theme.muted);y+=28;for(auto* d:visibleDevices()){if(y+34>r.bottom()-65)break;button(d->name,{r.x+8,y,r.w-16,34},[this,id=d->id]{selectDevice(id);},Icon::Device,views[1].selected==d->id);y+=35;}}
        if(focus.active==3&&y+80<r.bottom()-65){y+=15;for(const auto& department:snapshot.departments){if(!organizationFilter.empty()&&department.organizationId!=organizationFilter)continue;if(y+34>r.bottom()-65)break;button(department.name,{r.x+8,y,r.w-16,34},[this,id=department.id]{selectContext("department:"+id);},Icon::Organization,view().context=="department:"+department.id);y+=35;}}
        line(r.x,r.bottom()-30,r.right(),r.bottom()-30,theme.border);label(snapshot.persona.scopeLabel,{r.x+14,r.bottom()-24,r.w-28,20},11,false,theme.muted);buildingContext=false;
    }
    void home(){
        const std::array<std::string,4> titles={"Обзор инфраструктуры","Рабочее пространство компании","Рабочее пространство отдела","Моё рабочее пространство"};heading(titles[static_cast<size_t>(core.role())],isDemo()?"Демонстрационное пространство · устройства, задачи и события":"Рабочий режим · доверенный сервис не подключён");
        auto r=body();std::vector<const em::Device*> devices;int online=0,warnings=0;for(const auto& d:snapshot.devices)if(org(d)){devices.push_back(&d);online+=d.status=="online";warnings+=d.status=="warning";}
        std::array<std::string,4> captions={"Устройства в сети","Активные сеансы","Требуют внимания","Задачи в работе"};int tasks=0;for(const auto& task:snapshot.tasks)if(org(task)&&task.status!="done")++tasks;
        std::array<std::string,4> values={std::to_string(online)+" / "+std::to_string(devices.size()),std::to_string(activeSessions()),std::to_string(warnings),std::to_string(tasks)};
        for(int i=0;i<4;i++){float x=r.x+r.w*i/4;label(captions[i],{x+8,r.y+7,r.w/4-16,22},13,false,theme.muted);label(values[i],{x+8,r.y+35,r.w/4-16,40},30,true);if(i)line(x,r.y,x,r.y+78,theme.border);}
        float y=r.y+108;label("Рабочие места",{r.x,y,r.w-220,26},18,true);button("Поддержка",{r.right()-210,y-4,100,32},[this]{createRequest();},Icon::Help);button("Все устройства",{r.right()-106,y-4,106,32},[this]{selectSection(1);},Icon::Devices);
        table({"Устройство","Платформа","Состояние","CPU","Отклик"},deviceRows(devices),{r.x,y+36,r.w,std::max(110.f,r.h-270)},[this](const auto& id){selectDevice(id);});
        y=r.bottom()-112;line(r.x,y-12,r.right(),y-12,theme.border);label("Мои задачи",{r.x,y,r.w*.55f,26},17,true);int shown=0;for(const auto& task:snapshot.tasks){if(!org(task)||shown==2)continue;button((task.status=="done"?"✓ ":"○ ")+task.title,{r.x,y+32+shown*34,r.w*.60f,32},[this,id=task.id,version=task.version]{execute("task.toggle",id,{},version);rebuild();},Icon::Check,task.status=="done",core.can("task.toggle",task.id));++shown;}
        label("Последние события",{r.x+r.w*.65f,y,r.w*.35f,26},17,true);if(!snapshot.notifications.empty())label(snapshot.notifications.front().title,{r.x+r.w*.65f,y+34,r.w*.35f,60},13,false,theme.muted);
    }
    void devices(){
        auto* d=device();if(!d){heading("Устройства",snapshot.persona.scopeLabel+" · доступные рабочие места");auto r=body();auto rows=deviceRows(visibleDevices());label(std::to_string(rows.size())+" доступных устройств",{r.x,r.y,r.w,24},13,false,theme.muted);table({"Устройство","Платформа","Состояние","CPU","Отклик"},std::move(rows),{r.x,r.y+34,r.w,r.h-34},[this](const auto& id){selectDevice(id);});return;}
        heading(d->name,d->platform+" · "+statusName(d->status)+" · "+d->location);button("К списку",{layout.workspace.right()-130,layout.workspace.y+22,104,32},[this]{views[1].selected.clear();rebuild();},Icon::ChevronLeft);
        const std::vector<std::pair<std::string,std::string>> tabs={{"overview","Обзор"},{"desktop","Экран"},{"terminal","Терминал"},{"files","Файлы"},{"resources","Ресурсы"},{"services","Службы"},{"network","Сеть"},{"journal","Журнал"},{"settings","Настройки"}};
        if(!contains(d->allowedTabs,views[1].tab))views[1].tab="overview";auto r=body();float x=r.x;float tabw=std::max(65.f,std::min(106.f,r.w/std::max<size_t>(1,d->allowedTabs.size())));
        for(const auto& tab:tabs)if(contains(d->allowedTabs,tab.first)){button(tab.second,{x,r.y,tabw-2,34},[this,key=tab.first]{views[1].tab=key;filePreview.clear();rebuild();},Icon::Count,views[1].tab==tab.first);x+=tabw;}
        r.y+=52;r.h-=52;auto tab=views[1].tab;
        if(tab=="overview"){
            table({"Свойство","Значение"},{{"1",{"Платформа",d->platform}},{"2",{"Состояние",statusName(d->status)}},{"3",{"Расположение",d->location}},{"4",{"Модель",d->model}},{"5",{"Загрузка CPU",metric(d->cpu)}},{"6",{"Память",metric(d->memory)}},{"7",{"Хранилище",metric(d->disk)}},{"8",{"Время работы",d->uptime}},{"9",{"Источник",isDemo()?"Синтетическое устройство":"Доверенный сервис"}}},r);return;}
        if(tab=="desktop"){remote(*d,r);return;}
        if(tab=="terminal"){
            std::string key=snapshot.persona.id+":"+d->id;auto& history=terminalHistory[key];if(history.empty())history="Демонстрационный терминал\r\nКоманды не выполняются в локальной или удалённой ОС. Введите help.\r\n";
            text(history,{r.x,r.y,r.w,std::max(70.f,r.h-58)});ensureInput({r.x,r.bottom()-42,r.w-124,34});button("Выполнить",{r.right()-114,r.bottom()-42,114,34},[this]{runTerminal();},Icon::Terminal);return;}
        if(tab=="files"){files(*d,r);return;}
        if(tab=="resources"){
            std::array<std::pair<std::string,int>,3> readings={{{"Процессор",d->cpu},{"Оперативная память",d->memory},{"Хранилище",d->disk}}};float y=r.y+14;
            for(const auto& [title,value]:readings){label(title,{r.x,y,r.w,24},18,true);label(metric(value),{r.right()-150,y,150,26},18,false,theme.accent);shape({r.x,y+40,r.w,8},theme.border);if(value>=0)shape({r.x,y+40,r.w*std::clamp(value,0,100)/100.f,8},theme.accent);y+=92;}
            label("Демонстрационная выборка · измерения реального устройства не выполняются",{r.x,y,r.w,48},13,false,theme.muted);return;}
        if(tab=="services"){
            std::vector<TableRow> rows;for(const auto& item:d->services)rows.push_back({item.id,{item.name,item.enabled?"Работает":"Остановлена",item.description}});table({"Служба","Состояние","Назначение"},rows,{r.x,r.y,r.w,r.h-50},[this,id=d->id](const auto& service){toggleService(id,service);});button("Переключить выбранную",{r.x,r.bottom()-38,235,34},[this,id=d->id]{toggleService(id,selectedRow());},Icon::Power,false,core.can("service.toggle",d->id));return;}
        if(tab=="network"){
            table({"Параметр","Значение"},{{"adapter",{"Адаптер",d->adapter}},{"address",{"Адрес",d->address.empty()?"Недоступен в вашей области":d->address}},{"latency",{"Отклик",metric(d->latency," мс")}},{"status",{"Состояние",statusName(d->status)}}},{r.x,r.y,r.w,r.h-52});button("Диагностика демосети",{r.x,r.bottom()-38,245,34},[this,id=d->id]{diagnoseNetwork(id);},Icon::Activity,false,core.can("network.diagnose",d->id)&&d->status!="offline");return;}
        if(tab=="journal"){std::vector<TableRow> rows;for(const auto& item:d->logs)rows.push_back({item.id,{item.time,item.level,item.message}});table({"Время","Уровень","Событие"},rows,r);return;}
        if(tab=="settings"){
            setting(r,0,"Имя устройства",d->name,"Изменить",[this,id=d->id,name=d->name,version=d->version]{Prompt p;p.a=w(name);if(p.run(window,L"Имя демонстрационного устройства",L"Новое имя")){execute("device.update",id,{{"name",s(p.a)}},version);rebuild();}});
            setting(r,1,"Перезапуск","Изменяет только демонстрационную модель","Перезапустить",[this,id=d->id,version=d->version]{execute("device.restart",id,{},version);rebuild();});
            label("Реальные административные операции появятся после подключения доверенного транспорта.",{r.x,r.y+174,r.w,70},14,false,theme.muted);
        }
    }
    std::string nextSessionQuality{"balanced"};bool nextSessionAudio{};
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
    void runTerminal(){const auto* d=device();if(!d||!input)return;auto command=s(windowText(input));if(command.empty())return;const auto deviceId=d->id;const auto historyKey=snapshot.persona.id+":"+deviceId;auto result=execute("terminal.run",deviceId,{{"command",command}});auto& history=terminalHistory[historyKey];if(result.clear)history.clear();else{history+="\r\n> "+command+"\r\n"+(result.ok?result.output:result.message)+"\r\n";trimHistory(history);}SetWindowTextW(input,L"");terminalDrafts[historyKey].clear();rebuild();SetFocus(input);}
    void toggleService(const std::string& deviceId,const std::string& serviceId){if(!core.can("service.toggle",deviceId)){say("Недостаточно разрешений для изменения службы");return;}for(const auto& d:snapshot.devices)if(d.id==deviceId)for(const auto& service:d.services)if(service.id==serviceId){const auto enabled=service.enabled?"false":"true";const auto version=d.version;execute("service.toggle",deviceId,{{"serviceId",serviceId},{"enabled",enabled}},version);rebuild();return;}say("Выберите доступную службу");}
    bool diagnoseNetwork(std::string id={}){
        if(id.empty()){std::vector<std::string> ids;HMENU menu=CreatePopupMenu();for(const auto& d:snapshot.devices)if(org(d)&&core.can("network.diagnose",d.id)&&d.status!="offline"){ids.push_back(d.id);AppendMenuW(menu,MF_STRING,ids.size(),w(d.name).c_str());}if(ids.empty()){DestroyMenu(menu);say("Нет доступного узла для диагностики");return false;}POINT point{};GetCursorPos(&point);const auto chosen=TrackPopupMenu(menu,TPM_RETURNCMD,point.x,point.y,0,window,nullptr);DestroyMenu(menu);if(chosen<=0||static_cast<size_t>(chosen)>ids.size())return false;id=ids[chosen-1];}
        if(!core.can("network.diagnose",id)){say("Диагностика недоступна в вашей области");return false;}auto result=execute("network.diagnose",id,{{"kind","ping"}});if(!quiet)showText("Диагностика",result.output.empty()?result.message:result.output);rebuild();return result.ok;
    }
    void files(const em::Device& d,Rect r){
        label(filesPath,{r.x,r.y,r.w-110,26},14,true);button("Выше",{r.right()-95,r.y-4,95,32},[this]{if(filesPath!="/workspace"){auto slash=filesPath.find_last_of('/');filesPath=filesPath.substr(0,slash);if(filesPath.empty())filesPath="/workspace";filePreview.clear();rebuild();}},Icon::ChevronUp,false,filesPath!="/workspace");
        if(!filePreview.empty()){text(filePreview,{r.x,r.y+44,r.w,r.h-90});button("Закрыть просмотр",{r.x,r.bottom()-34,190,32},[this]{filePreview.clear();rebuild();},Icon::Close);return;}
        em::Command command{"files.list",d.id,{{"path",filesPath}}};command.expectedInstanceId=snapshot.instanceId;auto result=core.execute(command);if(result.snapshot.revision>snapshot.revision)PostMessageW(window,RefreshMessage,0,0);currentFiles.clear();if(!result.ok){label(result.message.empty()?"Не удалось получить список файлов":result.message,{r.x,r.y+48,r.w,70},15,false,theme.danger);return;}currentFiles=result.files;std::vector<TableRow> rows;
        for(const auto& file:currentFiles)if(matches(file.name,view().query))rows.push_back({file.path,{file.name,(file.type=="directory"||file.type=="folder")?"Папка":file.type,file.size,file.modified}});
        table({"Имя","Тип","Размер","Изменён"},rows,{r.x,r.y+44,r.w,r.h-44},[this,id=d.id](const auto& path){auto it=std::find_if(currentFiles.begin(),currentFiles.end(),[&](const auto& item){return item.path==path;});if(it==currentFiles.end())return;if(it->type=="directory"||it->type=="folder")filesPath=path;else{auto result=execute("files.open",id,{{"path",path}});filePreview=result.ok?result.output:result.message;}rebuild();});
    }
    void network(){
        static const std::map<std::string,std::string> names={{"overview","Обзор сети"},{"nodes","Узлы сети"},{"topology","Топология"},{"connections","Соединения"},{"vpn","VPN"},{"resources","Сетевые ресурсы"},{"diagnostics","Диагностика сети"},{"policies","Политики доступа"}};
        auto found=names.find(view().context);heading(found==names.end()?"Сеть":found->second,snapshot.persona.scopeLabel+" · только доступные узлы и связи");auto r=body();
        if(view().context=="topology"){topology(r);return;}
        if(view().context=="policies"){policies(r);return;}
        if(view().context=="vpn"){
            setting(r,0,"Демонстрационный VPN",vpn?"Включён в синтетической модели":"Выключен в синтетической модели",vpn?"Выключить":"Включить",[this]{vpn=!vpn;rebuild();});label("Сетевые маршруты Windows не изменяются. Настоящий туннель требует доверенного сервиса и отдельного адаптера.",{r.x,r.y+120,r.w,70},15,false,theme.muted);return;}
        if(view().context=="diagnostics"){
            label("Проверка видимых соединений",{r.x,r.y,r.w,30},20,true);label("Выберите доступный узел. Проверка выполняется внутри синтетической модели; системные ping и сканирование не запускаются.",{r.x,r.y+48,r.w,70},14,false,theme.muted);bool allowed=false;for(const auto& d:snapshot.devices)if(org(d)&&core.can("network.diagnose",d.id)&&d.status!="offline")allowed=true;button("Выбрать узел для диагностики",{r.x,r.y+140,300,40},[this]{diagnoseNetwork();},Icon::Activity,false,allowed);return;}
        if(view().context=="nodes"||view().context=="resources"){
            std::vector<const em::Device*> devices;for(const auto& d:snapshot.devices)if(org(d)&&matches(d.name,view().query))devices.push_back(&d);table({"Узел","Платформа","Состояние","CPU","Отклик"},deviceRows(devices),r,[this](const auto& id){selectDevice(id);});return;}
        std::vector<TableRow> rows;for(const auto& edge:snapshot.connections){auto name=[&](const std::string& id){for(const auto& d:snapshot.devices)if(d.id==id&&org(d))return d.name;return std::string{};};const auto from=name(edge.source),to=name(edge.target);if(from.empty()||to.empty()||!matches(from+to,view().query))continue;rows.push_back({edge.id,{from,to,edge.protocol,metric(edge.latency," мс"),statusName(edge.status)}});}
        table({"Источник","Назначение","Протокол","Отклик","Состояние"},rows,{r.x,r.y,r.w,r.h-50});button("Открыть топологию",{r.x,r.bottom()-38,205,34},[this]{selectContext("topology");},Icon::Network);
    }
    float graphZoom{1};float graphOffsetX{},graphOffsetY{};bool vpn{true};
    void topology(Rect r){
        button("−",{r.x,r.y,36,32},[this]{graphZoom=std::max(.55f,graphZoom-.15f);rebuild();});button("+",{r.x+42,r.y,36,32},[this]{graphZoom=std::min(1.7f,graphZoom+.15f);rebuild();});button("По размеру",{r.x+88,r.y,125,32},[this]{graphZoom=1;graphOffsetX=graphOffsetY=0;rebuild();},Icon::Maximize);
        button("←",{r.right()-150,r.y,32,32},[this]{graphOffsetX-=30;rebuild();});button("→",{r.right()-112,r.y,32,32},[this]{graphOffsetX+=30;rebuild();});button("↑",{r.right()-74,r.y,32,32},[this]{graphOffsetY-=30;rebuild();});button("↓",{r.right()-36,r.y,32,32},[this]{graphOffsetY+=30;rebuild();});
        Rect graph={r.x,r.y+52,r.w,std::max(90.f,r.h-110)};shape(graph,theme.surface);std::vector<const em::Device*> devices;for(const auto& d:snapshot.devices)if(org(d)&&matches(d.name,view().query))devices.push_back(&d);int columns=std::max(2,static_cast<int>(graph.w/225));int rows=std::max(1,(static_cast<int>(devices.size())+columns-1)/columns);std::map<std::string,Rect> positions;
        for(size_t i=0;i<devices.size();++i){float cx=graph.x+graph.w*.5f+((i%columns+.5f)*graph.w/columns-graph.w*.5f)*graphZoom+graphOffsetX;float cy=graph.y+graph.h*.5f+((i/columns+.5f)*graph.h/rows-graph.h*.5f)*graphZoom+graphOffsetY;positions[devices[i]->id]={cx-85,cy-24,170,48};}
        for(const auto& edge:snapshot.connections)if(positions.contains(edge.source)&&positions.contains(edge.target)){auto a=positions[edge.source],b=positions[edge.target];auto chosen=view().selected==edge.source||view().selected==edge.target;line(a.x+a.w/2,a.y+a.h/2,b.x+b.w/2,b.y+b.h/2,chosen?theme.accent:theme.border,chosen?2:1);}
        for(auto* d:devices){auto p=positions[d->id];if(p.x<graph.x||p.right()>graph.right()||p.y<graph.y||p.bottom()>graph.bottom())continue;button(d->name,p,[this,id=d->id]{views[2].selected=id;rebuild();},Icon::Device,view().selected==d->id);}
        if(!view().selected.empty()){for(auto* d:devices)if(d->id==view().selected){label(d->name+" · "+statusName(d->status)+" · "+metric(d->latency," мс"),{r.x,r.bottom()-42,r.w-155,38},14,true);button("Открыть узел",{r.right()-145,r.bottom()-44,145,34},[this,id=d->id]{selectDevice(id);},Icon::Device);}}
        else label(std::to_string(devices.size())+" видимых узлов · выберите узел для сведений",{r.x,r.bottom()-42,r.w,38},13,false,theme.muted);
    }
    void organization(){
        auto context=view().context;const auto* p=person();if(p){heading(p->name,p->title+" · "+statusName(p->status));auto r=body();button("К сотрудникам",{r.right()-160,r.y,160,32},[this]{views[3].selected.clear();rebuild();},Icon::ChevronLeft);label(p->email,{r.x,r.y+12,r.w-180,26},14,false,theme.muted);label(p->schedule+" · "+p->location,{r.x,r.y+52,r.w,30},15);std::vector<const em::Device*> devices;for(const auto& d:snapshot.devices)if(d.ownerId==p->id)devices.push_back(&d);table({"Устройство","Платформа","Состояние","CPU","Отклик"},deviceRows(devices),{r.x,r.y+104,r.w,r.h-104},[this](const auto& id){selectDevice(id);});return;}
        std::map<std::string,std::string> names={{"overview","Организация"},{"people","Сотрудники"},{"tasks","Рабочие задачи"},{"schedule","Расписание"},{"requests","Заявки"},{"reports","Отчёты"},{"permissions","Роли и разрешения"}};heading(names.contains(context)?names[context]:"Отдел",snapshot.persona.scopeLabel);auto r=body();
        if(context=="permissions"){permissions(r);return;}
        if(context=="tasks"){
            std::vector<TableRow> rows;for(const auto& task:snapshot.tasks)if(org(task)&&matches(task.title,view().query))rows.push_back({task.id,{task.title,statusName(task.status),task.priority,task.due}});table({"Задача","Статус","Приоритет","Срок"},rows,{r.x,r.y,r.w,r.h-50},[this](const auto& id){toggleTask(id);});button("Изменить статус",{r.x,r.bottom()-38,190,34},[this]{toggleTask(selectedRow());},Icon::Check);return;}
        if(context=="requests"){
            std::vector<TableRow> rows;for(const auto& item:snapshot.requests)if(org(item)&&matches(item.title,view().query))rows.push_back({item.id,{item.title,statusName(item.decision.empty()?item.status:item.decision),item.priority,item.createdAt}});table({"Заявка","Состояние / решение","Приоритет","Создана"},rows,{r.x,r.y,r.w,r.h-54},[this](const auto& id){for(const auto& item:snapshot.requests)if(item.id==id)showText(item.title,item.description+"\r\n"+statusName(item.status));});button("Создать заявку",{r.x,r.bottom()-38,172,34},[this]{createRequest();},Icon::Add);
            bool mayResolve=false;for(const auto& item:snapshot.requests)if(org(item)&&core.can("request.resolve",item.id))mayResolve=true;if(mayResolve){button("Согласовать",{r.x+184,r.bottom()-38,140,34},[this]{resolveRequest("approved");},Icon::Check);button("Отклонить",{r.x+336,r.bottom()-38,130,34},[this]{resolveRequest("rejected");},Icon::Close);}return;}
        if(context=="reports"){
            std::vector<TableRow> rows;for(const auto& report:snapshot.reports)if(org(report))rows.push_back({report.id,{report.title,report.period,report.value,report.trend}});table({"Отчёт","Период","Значение","Изменение"},rows,{r.x,r.y,r.w,r.h-50});button("Экспорт CSV",{r.x,r.bottom()-38,155,34},[this]{exportReport();},Icon::Download);return;}
        std::vector<TableRow> rows;for(const auto& item:snapshot.people){if(!org(item)||!matches(item.name+" "+item.title,view().query))continue;if(context.starts_with("department:")&&item.departmentId!=context.substr(11))continue;std::string department;for(const auto& d:snapshot.departments)if(d.id==item.departmentId)department=d.name;rows.push_back({item.id,{item.name,context=="schedule"?item.schedule:item.title,department,statusName(item.status)}});}
        table({"Сотрудник",context=="schedule"?"Расписание":"Должность","Отдел","Состояние"},rows,r,[this](const auto& id){views[3].selected=id;rebuild();});
    }
    void toggleTask(const std::string& id){if(id.empty()){say("Выберите задачу");return;}if(!core.can("task.toggle",id)){say("Изменение этой задачи недоступно в вашей области");return;}for(const auto& task:snapshot.tasks)if(task.id==id){execute("task.toggle",id,{},task.version);rebuild();return;}}
    void createRequest(){if(!core.can("request.create")){say("Создание заявки недоступно без доверенного профиля");return;}Prompt prompt;if(prompt.run(window,L"Создать демонстрационную заявку",L"Тема",L"Описание")){auto result=execute("request.create",{},{{"title",s(prompt.a)},{"description",s(prompt.b)}});if(result.ok){focus.select(3);views[3].context="requests";views[3].selected.clear();}rebuild();}}
    void resolveRequest(const std::string& decision){auto id=selectedRow();if(id.empty()){say("Выберите заявку");return;}if(!core.can("request.resolve",id)){say("Решение по этой заявке недоступно в вашей области");return;}for(const auto& item:snapshot.requests)if(item.id==id){execute("request.resolve",id,{{"decision",decision}},item.version);rebuild();return;}}
    void setting(Rect area,int index,std::string title,std::string value,std::string action,std::function<void()> callback,bool enabled=true){float y=area.y+index*78;if(y+68>area.bottom())return;label(std::move(title),{area.x,y+3,area.w-180,25},15,true);label(std::move(value),{area.x,y+32,area.w-180,32},12,false,theme.muted);button(std::move(action),{area.right()-165,y+10,165,36},std::move(callback),Icon::Count,false,enabled);line(area.x,y+70,area.right(),y+70,theme.border);}
    void permissions(Rect r){std::vector<TableRow> rows;for(const auto& grant:snapshot.persona.grants){std::string scope=grant.scope.kind==em::ScopeKind::Global?"Все организации":grant.scope.kind==em::ScopeKind::Organization?"Своя организация":grant.scope.kind==em::ScopeKind::Department?"Назначенный отдел":grant.scope.kind==em::ScopeKind::Owner?"Свои ресурсы":"Указанный ресурс";rows.push_back({grant.permission+scope,{grant.permission,scope}});}table({"Полномочие","Область"},rows,r);}
    void policies(Rect r){std::vector<TableRow> rows;for(const auto& p:snapshot.policies)if(org(p))rows.push_back({p.id,{p.label,p.value,p.scope,p.editable?"Можно изменить":"Только чтение"}});table({"Политика","Значение","Область","Доступ"},rows,{r.x,r.y,r.w,r.h-50},[this](const auto& id){editPolicy(id);});button("Изменить выбранную",{r.x,r.bottom()-38,230,34},[this]{editPolicy(selectedRow());},Icon::Settings);}
    void editPolicy(const std::string& id){if(id.empty()){say("Выберите политику");return;}for(const auto& p:snapshot.policies)if(p.id==id){if(!p.editable||!core.can("policy.update",id)){say("Политика доступна только для чтения");return;}const auto version=p.version;Prompt dialog;dialog.a=w(p.value);if(dialog.run(window,w(p.label),L"Новое значение")){execute("policy.update",id,{{"value",s(dialog.a)}},version);rebuild();}return;}}
    void system(){
        std::map<std::string,std::string> names={{"general","Общие настройки"},{"profile","Профиль"},{"appearance","Оформление"},{"sound","Звуковое сопровождение"},{"shortcuts","Горячие клавиши"},{"notifications","Уведомления"},{"security","Безопасность"},{"permissions","Разрешения"},{"policies","Политики"},{"integrations","Интеграции"},{"plugins","Плагины"},{"updates","Обновления"},{"diagnostics","Диагностика"},{"zephyr","Zephyr"},{"about","О приложении"}};auto context=view().context;heading(names.contains(context)?names[context]:"Система","Настройки приложения и общие компоненты экосистемы");auto r=body();
        if(context=="permissions"){permissions(r);return;}if(context=="policies"){policies(r);return;}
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
            glyph(Icon::Mesh,{r.x+12,r.y+270,76,76},theme.accent);label("Общая дизайн-система Exoboot",{r.x+115,r.y+277,r.w-130,34},21,true);label("Direct2D · DirectWrite · оригинальные векторные ресурсы",{r.x+115,r.y+320,r.w-130,42},13,false,theme.muted);return;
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
            table({"Компонент","Версия","Состояние"},{{"1",{"Companion UI","0.4.0","Встроен"}},{"2",{"Shared UI / Exoboot","12c5ad8","Встроен"}},{"3",{"Zephyr","0.4.0","Встроен"}},{"4",{"Demo transport","0.4.0","Изолированный деморежим"}},{"5",{"Live transport","Контракт","Отключён до интеграции"}}},r);return;
        }
        if(context=="updates"){
            setting(r,0,"Установленная версия","0.4.0 · Windows x64 native","Проверить",[this]{say("Автоматический канал обновлений пока не настроен. Текущая версия: 0.4.0.");});label("Сборки выпускаются в репозитории EmergMesh. Приложение не загружает и не исполняет обновления без настроенного доверенного канала.",{r.x,r.y+118,r.w,90},15,false,theme.muted);return;
        }
        if(context=="diagnostics"){
            std::vector<TableRow> rows={{"1",{"Версия","0.4.0"}},{"2",{"Рендерер","Win32 · Direct2D · DirectWrite"}},{"3",{"DPI",std::to_string(static_cast<int>(dpi))}},{"4",{"Режим",em::modeName(core.mode())}},{"5",{"Доступные устройства",std::to_string(snapshot.devices.size())}},{"6",{"Активные сеансы",std::to_string(activeSessions())}},{"7",{"Ревизия модели",std::to_string(snapshot.revision)}},{"8",{"Системный трей",agent.trayVisible()?"Доступен":"Недоступен"}}};table({"Параметр","Значение"},rows,{r.x,r.y,r.w,r.h-50});button("Сохранить отчёт",{r.x,r.bottom()-38,190,34},[this]{exportReport();},Icon::Download);return;
        }
        if(context=="zephyr"){
            setting(r,0,"Универсальная панель","Общие тема, звук, подключения и сеансы","Открыть Zephyr",[this]{if(!zephyr)toggleZephyr();});setting(r,1,"Тема и звук","Один источник настроек для всей оболочки","Оформление",[this]{selectContext("appearance");});return;
        }
        glyph(Icon::Mesh,{r.x+8,r.y+8,78,78},theme.accent);label("EmergMesh Companion",{r.x+110,r.y+12,r.w-120,40},26,true);label("0.4.0 · Native Windows x64",{r.x+110,r.y+62,r.w-120,28},15,false,theme.muted);label("Нативная оболочка экосистемы\nC++20 · Win32 · Direct2D / DirectWrite\nОбщие компоненты Exoboot · GPL-2.0-only\nВеб-эталон: EmergMesh Companion 0.3.0\nРепозиторий: github.com/Garyu-tt/EmergMesh",{r.x+8,r.y+132,r.w-16,190},16);button("Исходники",{r.x+8,r.y+345,150,36},[this]{ShellExecuteW(window,L"open",L"https://github.com/Garyu-tt/EmergMesh",nullptr,nullptr,SW_SHOW);},Icon::Globe);
    }

    void zephyrPanel(){
        auto r=layout.zephyr;buildingPanel=true;shape(r,theme.chrome);glyph(Icon::Zephyr,{r.x+22,r.y+24,34,34},theme.mint);label("Zephyr",{r.x+70,r.y+23,r.w-120,36},23);label("Ваше системное пространство",{r.x+70,r.y+62,r.w-92,28},12,false,theme.muted);button(900,"Закрыть Zephyr",{r.right()-48,r.y+20,34,34},[this]{toggleZephyr();},Icon::Close,false,false,true);line(r.x+20,r.y+105,r.right()-20,r.y+105,theme.border);
        float x=r.x+20,y=r.y+124,width=(r.w-48)/2;
        button(settings.theme=="dark"?"Obsidian":"Daylight",{x,y,width,58},[this]{settings.theme=settings.theme=="dark"?"light":"dark";save();applyTheme();},settings.theme=="dark"?Icon::Moon:Icon::Sun);
        button(vpn?"VPN · демо включён":"VPN · демо выключен",{x+width+8,y,width,58},[this]{vpn=!vpn;rebuild();},Icon::Shield,vpn);
        button(settings.sound?"Звуки включены":"Звуки выключены",{x,y+66,width,58},[this]{settings.sound=!settings.sound;save();agent.setPreferences(settings);rebuild();},Icon::Activity,settings.sound);
        button(settings.dnd?"Не беспокоить · да":"Не беспокоить · нет",{x+width+8,y+66,width,58},[this]{settings.dnd=!settings.dnd;save();agent.setPreferences(settings);rebuild();},Icon::Bell,settings.dnd);
        y+=153;line(x,y,r.right()-20,y,theme.border);label("Подключения",{x,y+24,r.w-40,25},17,true);label(isDemo()?"EmergMesh · демонстрационная модель":"EmergMesh · сервис не подключён",{x,y+64,r.w-40,36},13,false,theme.muted);
        y+=121;line(x,y,r.right()-20,y,theme.border);label("Удалённые сеансы · "+std::to_string(activeSessions()),{x,y+22,r.w-40,27},17,true);button("Прекратить все сеансы",{x,y+65,r.w-40,36},[this]{stopAll();},Icon::Stop,false,stoppableSessions());
        y+=126;if(y+130<r.bottom()-85){line(x,y,r.right()-20,y,theme.border);label("Уведомления",{x,y+20,r.w-40,27},17,true);int count=0;for(const auto& item:snapshot.notifications){if(count++>=2||y+90>r.bottom()-110)break;button(item.title,{x,y+58,r.w-40,44},[this,id=item.id]{readNotifications.insert(id);rebuild();},Icon::Bell,!readNotifications.contains(item.id));y+=54;}}
        button("Системные настройки",{x,r.bottom()-58,r.w-40,36},[this]{zephyr=false;selectSection(4);},Icon::Settings);buildingPanel=false;
    }
    void roleMenu(){if(!isDemo()){say("Рабочую личность должен подтвердить доверенный сервис");return;}HMENU menu=CreatePopupMenu();for(int i=0;i<4;i++)AppendMenuW(menu,MF_STRING|(static_cast<int>(core.role())==i?MF_CHECKED:0),i+1,w(em::roleName(static_cast<em::Role>(i))).c_str());POINT point{};GetCursorPos(&point);int selected=TrackPopupMenu(menu,TPM_RETURNCMD|TPM_RIGHTBUTTON,point.x,point.y,0,window,nullptr);DestroyMenu(menu);if(selected){stopAll();core.setRole(static_cast<em::Role>(selected-1));snapshot=core.snapshot();settings.role=em::roleId(core.role());organizationFilter.clear();for(auto& v:views){v.selected.clear();v.query.clear();}focus.select(0);save();rebuild();}}
    void organizationMenu(){HMENU menu=CreatePopupMenu();AppendMenuW(menu,MF_STRING,1,L"Все доступные организации");int id=2;for(const auto& org:snapshot.organizations)AppendMenuW(menu,MF_STRING,id++,w(org.name).c_str());POINT point{};GetCursorPos(&point);int selected=TrackPopupMenu(menu,TPM_RETURNCMD,point.x,point.y,0,window,nullptr);DestroyMenu(menu);if(selected){organizationFilter=selected==1?"":snapshot.organizations[selected-2].id;for(auto& v:views)v.selected.clear();rebuild();}}
    void notificationsMenu(){HMENU menu=CreatePopupMenu();int id=1;for(const auto& item:snapshot.notifications)AppendMenuW(menu,MF_STRING|(readNotifications.contains(item.id)?MF_CHECKED:0),id++,w(item.title).c_str());if(snapshot.notifications.empty())AppendMenuW(menu,MF_STRING|MF_DISABLED,0,L"Уведомлений нет");POINT p{};GetCursorPos(&p);int selected=TrackPopupMenu(menu,TPM_RETURNCMD,p.x,p.y,0,window,nullptr);DestroyMenu(menu);if(selected>0&&selected<=static_cast<int>(snapshot.notifications.size())){const auto& item=snapshot.notifications[selected-1];readNotifications.insert(item.id);showText(item.title,item.text);rebuild();}}
    void changeMode(){stopAll();auto next=isDemo()?em::Mode::Live:em::Mode::Demo;core.setMode(next);applySnapshot(core.snapshot(),true);settings.mode=next==em::Mode::Demo?"demo":"live";organizationFilter.clear();for(auto& v:views){v.selected.clear();v.query.clear();}focus.select(0);narrowContextOpen=false;save();say(next==em::Mode::Live?"Рабочий режим: доверенный сервис ещё не подключён":"Открыта изолированная демонстрационная модель");}
    void credentialDialog(){if(settings.endpoint.empty()){say("Сначала укажите адрес доверенного сервиса");return;}const auto scope=endpointCredentialScope(settings.endpoint);Prompt p;if(!p.run(window,L"Учётные данные текущего сервиса",L"Имя пользователя",L"Токен / пароль · системное хранилище Windows",true))return;SensitiveText secret{s(p.b)};std::string error;bool ok=agent.writeCredential(scope,s(p.a),std::span<const std::uint8_t>(reinterpret_cast<const std::uint8_t*>(secret.value.data()),secret.value.size()),&error);say(ok?"Учётные данные текущего сервиса сохранены в Windows Credential Manager":error);}
    void showText(const std::string& title,const std::string& body){MessageBoxW(window,w(body).c_str(),w(title).c_str(),MB_OK|MB_ICONINFORMATION);}
    void exportReport(){
        const auto rows=tableRows;const auto columns=tableColumns;
        wchar_t filename[MAX_PATH]=L"EmergMesh-report.csv";OPENFILENAMEW dialog{sizeof(dialog)};dialog.hwndOwner=window;dialog.lpstrFilter=L"CSV\0*.csv\0\0";dialog.lpstrFile=filename;dialog.nMaxFile=MAX_PATH;dialog.Flags=OFN_OVERWRITEPROMPT|OFN_PATHMUSTEXIST;dialog.lpstrDefExt=L"csv";if(!GetSaveFileNameW(&dialog))return;
        std::ofstream out(std::filesystem::path(filename),std::ios::binary);out<<"\xEF\xBB\xBF";
        auto field=[](std::string value){const auto first=value.find_first_not_of(" \t\r\n");if(first!=std::string::npos&&std::string_view("=+-@").find(value[first])!=std::string_view::npos)value.insert(0,"'");std::string escaped="\"";for(char c:value){escaped+=c;if(c=='\"')escaped+='\"';}return escaped+"\"";};
        auto row=[&](const std::vector<std::string>& values){bool first=true;for(const auto& value:values){if(!first)out<<',';out<<field(value);first=false;}out<<"\r\n";};row(columns);for(const auto& item:rows)row(item.cells);out.flush();out.close();say(out.good()?"Отчёт сохранён. Учётные данные не включены.":"Не удалось полностью сохранить отчёт");
    }

    HWND activeOverlay() const{return zephyr?panel:layout.context_overlay&&layout.context.w>0?contextPanel:nullptr;}
    std::vector<HWND> overlayStops(HWND owner) const {
        std::vector<HWND> result;
        for(HWND child=GetWindow(owner,GW_CHILD);child;child=GetWindow(child,GW_HWNDNEXT))if(IsWindowVisible(child)&&IsWindowEnabled(child)&&(GetWindowLongPtrW(child,GWL_STYLE)&WS_TABSTOP))result.push_back(child);
        std::stable_sort(result.begin(),result.end(),[](HWND a,HWND b){RECT ar{},br{};GetWindowRect(a,&ar);GetWindowRect(b,&br);return ar.top==br.top?ar.left<br.left:ar.top<br.top;});return result;
    }
    void constrainFocus(bool backwards=false){const auto owner=activeOverlay();if(!owner)return;auto stops=overlayStops(owner);if(stops.empty()){SetFocus(owner);return;}auto found=std::find(stops.begin(),stops.end(),GetFocus());size_t index=found==stops.end()?(backwards?stops.size()-1:0):static_cast<size_t>(found-stops.begin());if(found!=stops.end())index=backwards?(index+stops.size()-1)%stops.size():(index+1)%stops.size();SetFocus(stops[index]);}
    void applyOverlayInteraction(){
        const auto overlay=activeOverlay();
        EnableWindow(contextPanel,!zephyr);EnableWindow(panel,TRUE);
        for(auto& [id,b]:buttons)if(b.used)EnableWindow(b.window,b.enabled&&(!overlay||IsChild(overlay,b.window)));
        for(auto [handle,used]:std::array<std::pair<HWND,bool>,4>{{{search,searchUsed},{input,inputUsed},{list,listUsed},{textBox,textUsed}}})if(handle){if(!used)ShowWindow(handle,SW_HIDE);EnableWindow(handle,used&&(!overlay||IsChild(overlay,handle)));}
    }

    void rebuild(){
        if(!window||!IsWindow(window)||!panel||!contextPanel||building||!target||exitRequested)return;
        const HWND focused=GetFocus();DWORD selectionStart{},selectionEnd{};const bool focusedEdit=focused&&(focused==search||focused==input||focused==textBox);if(focusedEdit)SendMessageW(focused,EM_GETSEL,reinterpret_cast<WPARAM>(&selectionStart),reinterpret_cast<LPARAM>(&selectionEnd));
        building=true;struct Guard{bool& flag;~Guard(){flag=false;}} guard{building};scene.clear();panelScene.clear();contextScene.clear();actions.clear();for(auto& [id,b]:buttons)b.used=false;searchUsed=inputUsed=listUsed=textUsed=false;nextId=2000;buildingPanel=buildingContext=false;
        RECT client{};GetClientRect(window,&client);const bool narrow=static_cast<float>(client.right)*96.f/dpi<900.f;
        layout=ui::compute_layout(static_cast<float>(client.right),static_cast<float>(client.bottom),dpi,static_cast<float>(settings.contextWidth),focus.active!=0&&(narrow?narrowContextOpen:!settings.contextCollapsed));theme=ui::colors(settings.theme=="light"?1:0);
        shape(layout.top,theme.chrome);shape(layout.rail,theme.chrome);shape(layout.status,theme.chrome);
        for(size_t i=0;i<5;i++)button(static_cast<int>(100+i),s(ui::roots()[i].label_ru),layout.navigation[i],[this,i]{selectSection(i);},ui::roots()[i].icon,i==focus.active,true);
        glyph(Icon::Mesh,{20,12,25,25},theme.accent);label("EmergMesh",{55,10,110,29},16,true);if(layout.width>1100)label("Companion",{160,13,90,25},12,false,theme.muted);
        float right=layout.width;button(10,em::roleName(core.role()),{right-205,7,150,34},[this]{roleMenu();},Icon::Person,false,false,false,isDemo());button(11,"Zephyr",{right-48,7,36,34},[this]{toggleZephyr();},Icon::Zephyr,false,false,true);button(12,"Уведомления",{right-250,7,34,34},[this]{notificationsMenu();},Icon::Bell,false,false,true);
        button(13,activeSessions()?std::to_string(activeSessions())+" сеанс":"Нет сеансов",{right-405,7,146,34},[this]{if(!zephyr)toggleZephyr();},Icon::Remote,activeSessions()>0);
        if(layout.width>1020)button(14,organizationFilter.empty()?"Организации":organizationFilter,{270,7,200,34},[this]{organizationMenu();},Icon::Organization);
        if(layout.width>870)button(15,isDemo()?"Демонстрация":"Рабочий режим",{right-560,7,150,34},[this]{changeMode();},Icon::Shield,isDemo());
        context();if(focus.active>0&&layout.context.w<1)button(111,"Показать контекстную панель",{layout.workspace.x+4,layout.workspace.y+4,28,25},[this]{if(layout.width<900.f)narrowContextOpen=true;else{settings.contextCollapsed=false;save();}rebuild();if(search&&IsWindowVisible(search))SetFocus(search);},Icon::ChevronRight,false,false,true);
        if(focus.active==0)home();else if(focus.active==1)devices();else if(focus.active==2)network();else if(focus.active==3)organization();else system();
        std::string status=banner.empty()?(isDemo()?"Синтетические данные · реальные устройства не подключены":"Рабочий режим · доверенный сервис не подключён"):banner;
        label("EMERGMESH",{14,layout.status.y+6,91,19},10,false,theme.muted);label(status,{112,layout.status.y+5,std::max(100.f,layout.width-305),21},11,false,theme.muted);label("0.4.0 · native",{layout.width-140,layout.status.y+5,125,21},11,false,theme.muted);
        auto positionPanel=[&](HWND handle,Rect r){float scale=dpi/96.f;SetWindowPos(handle,HWND_TOP,std::lround(r.x*scale),std::lround(r.y*scale),std::max(1l,std::lround(r.w*scale)),std::max(1l,std::lround(r.h*scale)),SWP_NOACTIVATE|SWP_SHOWWINDOW);};
        if(layout.context.w>0){positionPanel(contextPanel,layout.context);InvalidateRect(contextPanel,nullptr,FALSE);}else ShowWindow(contextPanel,SW_HIDE);
        if(zephyr){positionPanel(panel,layout.zephyr);zephyrPanel();}else ShowWindow(panel,SW_HIDE);
        for(auto& [id,b]:buttons)if(!b.used)ShowWindow(b.window,SW_HIDE);applyOverlayInteraction();
        const auto overlay=activeOverlay();if(focused&&IsWindow(focused)&&IsWindowVisible(focused)&&IsWindowEnabled(focused)&&(!overlay||IsChild(overlay,focused))){if(GetFocus()!=focused)SetFocus(focused);if(focusedEdit)SendMessageW(focused,EM_SETSEL,selectionStart,selectionEnd);}else if(overlay&&!IsChild(overlay,GetFocus()))constrainFocus();
        InvalidateRect(window,nullptr,FALSE);if(zephyr)InvalidateRect(panel,nullptr,FALSE);
    }
    void drawText(ID2D1RenderTarget* render,const TextRun& text,bool singleLine=false){
        std::wstring flattened;const std::wstring* content=&text.value;if(singleLine){flattened=text.value;for(auto& ch:flattened)if(ch==L'\r'||ch==L'\n'||ch==L'\t')ch=L' ';content=&flattened;}
        IDWriteTextFormat* format{};HRESULT hr=writeFactory->CreateTextFormat(L"Segoe UI",nullptr,text.bold?DWRITE_FONT_WEIGHT_SEMI_BOLD:DWRITE_FONT_WEIGHT_NORMAL,DWRITE_FONT_STYLE_NORMAL,DWRITE_FONT_STRETCH_NORMAL,text.size,L"ru-RU",&format);if(FAILED(hr))return;
        format->SetWordWrapping(singleLine?DWRITE_WORD_WRAPPING_NO_WRAP:DWRITE_WORD_WRAPPING_WRAP);format->SetParagraphAlignment(singleLine?DWRITE_PARAGRAPH_ALIGNMENT_CENTER:DWRITE_PARAGRAPH_ALIGNMENT_NEAR);
        IDWriteInlineObject* ellipsis{};if(singleLine&&SUCCEEDED(writeFactory->CreateEllipsisTrimmingSign(format,&ellipsis))){const DWRITE_TRIMMING trimming{DWRITE_TRIMMING_GRANULARITY_CHARACTER,0,0};format->SetTrimming(&trimming,ellipsis);}
        brush->SetColor(color(text.color));auto r=text.rect;render->DrawText(content->c_str(),static_cast<UINT32>(content->size()),format,D2D1::RectF(r.x,r.y,r.right(),r.bottom()),brush,D2D1_DRAW_TEXT_OPTIONS_CLIP);release(ellipsis);release(format);
    }
    void paint(HWND hwnd){PAINTSTRUCT ps{};HDC dc=BeginPaint(hwnd,&ps);RECT bounds{};GetClientRect(hwnd,&bounds);if(target&&brush&&SUCCEEDED(target->BindDC(dc,&bounds))){target->SetDpi(dpi,dpi);target->BeginDraw();target->Clear(color(hwnd==panel?theme.chrome:hwnd==contextPanel?theme.surface:theme.base));auto& draw=hwnd==panel?panelScene:hwnd==contextPanel?contextScene:scene;for(const auto& sh:draw.shapes){brush->SetColor(color(sh.color));auto r=D2D1::RectF(sh.rect.x,sh.rect.y,sh.rect.right(),sh.rect.bottom());if(sh.outline)target->DrawRectangle(r,brush,1);else target->FillRectangle(r,brush);}for(const auto& ln:draw.lines){brush->SetColor(color(ln.color));target->DrawLine(D2D1::Point2F(ln.x1,ln.y1),D2D1::Point2F(ln.x2,ln.y2),brush,ln.width);}for(const auto& gl:draw.glyphs)icons.draw(target,gl.icon,gl.rect,gl.color,brush);for(const auto& tx:draw.texts)drawText(target,tx);finishDrawing(target->EndDraw());}EndPaint(hwnd,&ps);}
    void drawButton(DRAWITEMSTRUCT* info){if(!info||!target||!brush)return;auto found=buttons.find(static_cast<int>(info->CtlID));if(found==buttons.end())return;auto& b=found->second;auto rc=info->rcItem;float width=(rc.right-rc.left)*96.f/dpi,height=(rc.bottom-rc.top)*96.f/dpi;if(FAILED(target->BindDC(info->hDC,&rc)))return;target->SetDpi(dpi,dpi);target->BeginDraw();bool pressed=(info->itemState&ODS_SELECTED)!=0,disabled=(info->itemState&ODS_DISABLED)!=0;auto background=b.selected?theme.active:(b.nav||b.panel?theme.chrome:theme.surface);target->Clear(color(pressed?theme.active:background));std::uint32_t foreground=disabled?theme.muted:b.selected?theme.accent:theme.text;
        if(b.nav){float icon=std::min(52.f,std::max(26.f,height*.36f));Rect iconRect{(width-icon)/2,height*.42f-icon/2,icon,icon};icons.draw(target,b.icon,iconRect,foreground,brush);drawText(target,{{4,height*.42f+icon/2+12,width-8,32},b.label,12,foreground,false});if(b.selected){brush->SetColor(color(theme.accent));target->FillRectangle(D2D1::RectF(0,height*.22f,3,height*.78f),brush);}}
        else{float textX=12;if(b.icon!=Icon::Count){float size=20;icons.draw(target,b.icon,{b.iconOnly?(width-size)/2:10,(height-size)/2,size,size},foreground,brush);textX=38;}if(!b.iconOnly)drawText(target,{{textX,2,std::max(5.f,width-textX-8),std::max(1.f,height-4)},b.label,13,foreground,b.selected},true);}
        if(info->itemState&ODS_FOCUS){brush->SetColor(color(theme.accent));target->DrawRectangle(D2D1::RectF(2,2,width-2,height-2),brush,2);}finishDrawing(target->EndDraw());
    }
    bool key(MSG& message){if(message.message!=WM_KEYDOWN&&message.message!=WM_SYSKEYDOWN)return false;bool ctrl=GetKeyState(VK_CONTROL)<0,alt=GetKeyState(VK_MENU)<0;
        if(ctrl&&alt&&message.wParam=='Q'){stopAll();return true;}if(alt&&message.wParam>='1'&&message.wParam<='5'){selectSection(message.wParam-'1');return true;}if(alt&&message.wParam=='Z'){toggleZephyr();return true;}if(message.wParam==VK_F11){toggleFullscreen();return true;}
        if(ctrl&&message.wParam=='K'){if(zephyr)toggleZephyr();if(focus.active==0)selectSection(1);if(layout.width<900.f)narrowContextOpen=true;else settings.contextCollapsed=false;rebuild();SetFocus(search);SendMessageW(search,EM_SETSEL,0,-1);return true;}
        if(message.wParam==VK_ESCAPE){if(zephyr)toggleZephyr();else if(layout.context_overlay){narrowContextOpen=false;rebuild();SetFocus(buttons[static_cast<int>(100+focus.active)].window);}else if(fullscreen)toggleFullscreen();return true;}
        if(message.wParam==VK_TAB&&activeOverlay()){constrainFocus(GetKeyState(VK_SHIFT)<0);return true;}
        if(message.wParam==VK_RETURN&&GetFocus()==input&&focus.active==1&&view().tab=="terminal"&&!activeOverlay()){runTerminal();return true;}
        if(message.wParam==VK_RETURN){auto found=actions.find(GetDlgCtrlID(GetFocus()));auto buttonState=buttons.find(GetDlgCtrlID(GetFocus()));if(found!=actions.end()&&buttonState!=buttons.end()&&buttonState->second.window==GetFocus()&&IsWindowEnabled(GetFocus())&&(!activeOverlay()||IsChild(activeOverlay(),GetFocus()))){auto callback=found->second;callback();return true;}}
        int id=GetDlgCtrlID(GetFocus());if(id>=100&&id<105&&(message.wParam==VK_UP||message.wParam==VK_DOWN||message.wParam==VK_LEFT||message.wParam==VK_RIGHT)){focus.focused=static_cast<size_t>(id-100);focus.move(message.wParam==VK_UP||message.wParam==VK_LEFT?-1:1);SetFocus(buttons[static_cast<int>(100+focus.focused)].window);return true;}return false;
    }
    LRESULT handle(HWND hwnd,UINT message,WPARAM wp,LPARAM lp){
        LRESULT agentResult{};if(hwnd==window&&agent.handleMessage(message,wp,lp,agentResult))return agentResult;
        switch(message){
        case WM_ERASEBKGND:return 1;
        case WM_PAINT:if(target)paint(hwnd);else{PAINTSTRUCT ps;BeginPaint(hwnd,&ps);EndPaint(hwnd,&ps);}return 0;
        case WM_DRAWITEM:drawButton(reinterpret_cast<DRAWITEMSTRUCT*>(lp));return TRUE;
        case WM_SIZE:if(hwnd==window&&wp!=SIZE_MINIMIZED)rebuild();return 0;
        case WM_DPICHANGED:if(hwnd==window){dpi=static_cast<float>(HIWORD(wp));auto* r=reinterpret_cast<RECT*>(lp);SetWindowPos(window,nullptr,r->left,r->top,r->right-r->left,r->bottom-r->top,SWP_NOZORDER|SWP_NOACTIVATE);setFont();rebuild();}return 0;
        case WM_GETMINMAXINFO:if(hwnd==window){auto* limits=reinterpret_cast<MINMAXINFO*>(lp);MONITORINFO info{sizeof(info)};GetMonitorInfoW(MonitorFromWindow(window,MONITOR_DEFAULTTONEAREST),&info);const LONG workWidth=std::max(320L,info.rcWork.right-info.rcWork.left),workHeight=std::max(240L,info.rcWork.bottom-info.rcWork.top);limits->ptMinTrackSize={std::min(static_cast<LONG>(760*dpi/96),workWidth),std::min(static_cast<LONG>(580*dpi/96),workHeight)};}return 0;
        case WM_COMMAND:{int id=LOWORD(wp);if(id==SearchId&&HIWORD(wp)==EN_CHANGE&&!building){view().query=s(windowText(search));if(focus.active==4)view().contextScroll=0;rebuild();return 0;}if(HIWORD(wp)==BN_CLICKED){auto found=actions.find(id);const auto control=buttons.find(id);if(found!=actions.end()&&control!=buttons.end()&&control->second.used&&IsWindowEnabled(control->second.window)&&(!lp||reinterpret_cast<HWND>(lp)==control->second.window)){auto callback=found->second;callback();return 0;}}break;}
        case WM_NOTIFY:{auto* header=reinterpret_cast<NMHDR*>(lp);if(header->idFrom==ListId&&!building){if(header->code==NM_DBLCLK||header->code==NM_RETURN){auto id=selectedRow();if(!id.empty()&&activateRow){auto callback=activateRow;callback(id);}return 0;}if(header->code==LVN_ITEMCHANGED){tableSelected=selectedRow();tableSelections[tableKey]=tableSelected;return 0;}if(header->code==LVN_COLUMNCLICK){auto* info=reinterpret_cast<NMLISTVIEW*>(lp);if(view().sortColumn==info->iSubItem)view().ascending=!view().ascending;else{view().sortColumn=info->iSubItem;view().ascending=true;}rebuild();return 0;}if(header->code==NM_RCLICK&&focus.active==1){auto id=selectedRow();if(!id.empty()){HMENU menu=CreatePopupMenu();AppendMenuW(menu,MF_STRING,1,L"Открыть устройство");AppendMenuW(menu,MF_STRING,2,L"Удалённый экран");POINT p;GetCursorPos(&p);int selected=TrackPopupMenu(menu,TPM_RETURNCMD,p.x,p.y,0,window,nullptr);DestroyMenu(menu);if(selected){selectDevice(id);if(selected==2&&device()&&contains(device()->allowedTabs,"desktop")){views[1].tab="desktop";rebuild();}}}return 0;}}break;}
        case WM_CTLCOLOREDIT:case WM_CTLCOLORSTATIC:{HDC dc=reinterpret_cast<HDC>(wp);auto rgb=[](std::uint32_t c){return RGB((c>>16)&255,(c>>8)&255,c&255);};SetTextColor(dc,rgb(theme.text));SetBkColor(dc,rgb(theme.surface));SetDCBrushColor(dc,rgb(theme.surface));return reinterpret_cast<LRESULT>(GetStockObject(DC_BRUSH));}
        case WM_LBUTTONDOWN:if(hwnd==window&&layout.context.w>0){float x=GET_X_LPARAM(lp)*96.f/dpi;if(std::abs(x-layout.context.right())<7){dragging=true;splitStart=x;splitWidth=static_cast<float>(settings.contextWidth);SetCapture(window);return 0;}}break;
        case WM_MOUSEMOVE:if(dragging){float x=GET_X_LPARAM(lp)*96.f/dpi;settings.contextWidth=std::clamp(static_cast<int>(splitWidth+x-splitStart),210,360);rebuild();return 0;}break;
        case WM_LBUTTONUP:if(dragging){dragging=false;ReleaseCapture();save();return 0;}break;
        case WM_CAPTURECHANGED:dragging=false;break;
        case WM_HOTKEY:if(static_cast<int>(wp)==EmergencyHotkey){stopAll();return 0;}break;
        case WM_TIMER:if(hwnd==window&&wp==RefreshTimer){refreshSnapshot();return 0;}break;
        case RefreshMessage:refreshSnapshot();return 0;
        case FaultMessage:{faultQueued=false;recoveringFault=true;const auto failure=banner;try{const bool stopped=stopAll(false);uiFaulted=!stopped;banner=failure;rebuild();}catch(...){uiFaulted=true;if(qa)PostMessageW(window,QaMessage+1,2,0);else MessageBoxW(window,L"Не удалось восстановить интерфейс. Локальный доступ к сеансам заблокирован.",L"EmergMesh Companion",MB_OK|MB_ICONERROR);}recoveringFault=false;return 0;}
        case GraphicsMessage:graphicsQueued=false;if(!createGraphics()){recordFault("Direct2D resources unavailable.");processExitCode=1;if(!qa)MessageBoxW(window,L"Не удалось восстановить Direct2D. Приложение завершает работу с локальной остановкой сеансов.",L"EmergMesh Companion",MB_OK|MB_ICONERROR);quit();}else{rebuild();RedrawWindow(window,nullptr,nullptr,RDW_INVALIDATE|RDW_ALLCHILDREN);}return 0;
        case WM_CLOSE:if(hwnd==window){if(!exitRequested&&settings.minimizeToTray&&!qa){if(!agent.hideToTray())quit();}else quit();return 0;}if(hwnd==panel){zephyr=false;rebuild();return 0;}break;
        case WM_QUERYENDSESSION:if(fullscreen)toggleFullscreen();settings.windowplacement=os::captureWindowPlacement(window);save();return TRUE;
        case WM_ENDSESSION:if(wp){exitRequested=true;stopAll(false);agent.shutdown();DestroyWindow(window);}return 0;
        case WM_DESTROY:if(hwnd==window){KillTimer(window,RefreshTimer);if(hotkeyRegistered){UnregisterHotKey(window,EmergencyHotkey);hotkeyRegistered=false;}PostQuitMessage(processExitCode);}return 0;
        case QaMessage:try{runQa();}catch(...){uiFaulted=true;banner="Native Windows self-test: exception";try{std::ofstream out(std::filesystem::path(w(qaPath)),std::ios::binary);out<<"{\"application\":\"EmergMesh Companion 0.4.0\",\"nativeWindows\":true,\"passed\":false,\"exception\":true}\n";}catch(...){}PostMessageW(window,QaMessage+1,2,0);}return 0;
        case QaMessage+1:processExitCode=static_cast<int>(wp);agent.shutdown();DestroyWindow(window);return 0;
        }
        return DefWindowProcW(hwnd,message,wp,lp);
    }
    void runQa(){
        // Executed inside the actual PE/Win32 process. It exercises only this
        // window and synthetic service; it never sends input to other programs.
        quiet=true;std::vector<std::pair<std::string,bool>> checks;auto check=[&](std::string name,bool ok){checks.emplace_back(std::move(name),ok);};
        check("native_window_visible",IsWindowVisible(window));check("direct2d_initialized",factory&&target&&brush&&writeFactory);
        core.setMode(em::Mode::Demo);for(int role=0;role<4;++role){core.setRole(static_cast<em::Role>(role));snapshot=core.snapshot();std::array<size_t,4> counts={15,13,7,3};check("role_"+em::roleId(core.role()),snapshot.devices.size()==counts[role]);for(size_t section=0;section<5;section++){focus.select(section);rebuild();UpdateWindow(window);check("view_"+std::to_string(role)+"_"+std::to_string(section),!scene.texts.empty()&&buttons[static_cast<int>(100+section)].selected&&IsWindowVisible(buttons[static_cast<int>(100+section)].window));}}
        core.setRole(em::Role::Employee);snapshot=core.snapshot();selectDevice("ws-anna");if(device()){const auto allowed=device()->allowedTabs;for(const auto& tab:std::vector<std::string>{"overview","desktop","terminal","files","resources","network","journal","settings"}){views[1].tab=tab;rebuild();UpdateWindow(window);check("device_tab_"+tab,views[1].tab==(contains(allowed,tab)?tab:"overview")&&!scene.texts.empty());}}
        auto result=execute("session.request","ws-anna");check("session_request",result.ok);if(result.ok){auto consent=execute("session.consent",result.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});check("session_consent",consent.ok);focus.select(0);stopAll();check("global_stop",activeSessions()==0);}
        auto active=focus.active;focus.move(1);check("focus_not_activation",focus.active==active);rebuild();float first=layout.navigation[0].h;bool equal=true;for(const auto& r:layout.navigation)equal=equal&&std::abs(r.h-first)<.05f;check("five_equal_navigation",equal);

        // Native control notifications must not be mistaken for button clicks.
        Prompt prompt;bool editsStayedOpen=false;const bool accepted=prompt.run(window,L"EmergMesh native self-test",L"Synthetic title",L"Synthetic description",false,[&](Prompt& dialog){SetWindowTextW(dialog.first,L"Тестовая тема");SetWindowTextW(dialog.second,L"Synthetic only");editsStayedOpen=IsWindow(dialog.window)&&!dialog.finished;PostMessageW(dialog.window,WM_COMMAND,MAKEWPARAM(IDOK,BN_CLICKED),reinterpret_cast<LPARAM>(GetDlgItem(dialog.window,IDOK)));});
        check("prompt_edit_notifications_do_not_submit",accepted&&editsStayedOpen&&prompt.a==L"Тестовая тема"&&prompt.b==L"Synthetic only");
        std::string history;for(int i=0;i<5000;++i)history+="Команда №"+std::to_string(i)+"\r\n";trimHistory(history);bool validHistory=false;try{validHistory=!w(history).empty()&&history.size()<=64000;}catch(...){}check("bounded_utf8_terminal_history",validHistory);
        check("volume_strict_finite_parser",!volumeFromText("nan")&&!volumeFromText("inf")&&!volumeFromText("75junk")&&!volumeFromText("101")&&volumeFromText("0")==0.&&volumeFromText("100")==1.);
        const auto oldEndpoint=settings.endpoint;auto invalidSettings=settings;invalidSettings.endpoint="http://not-loopback.invalid";check("invalid_settings_do_not_mutate_memory",!commitSettings(std::move(invalidSettings))&&settings.endpoint==oldEndpoint);
        check("credentials_bound_to_endpoint",endpointCredentialScope("https://alpha.invalid")!=endpointCredentialScope("https://beta.invalid"));

        core.setRole(em::Role::Admin);snapshot=core.snapshot();std::string serviceDevice,serviceId,networkDevice;bool serviceBefore=false;
        for(const auto& d:snapshot.devices){if(serviceDevice.empty()&&!d.services.empty()&&d.status!="offline"&&core.can("service.toggle",d.id)){serviceDevice=d.id;serviceId=d.services.front().id;serviceBefore=d.services.front().enabled;}if(networkDevice.empty()&&d.status!="offline"&&core.can("network.diagnose",d.id))networkDevice=d.id;}
        if(!serviceDevice.empty())toggleService(serviceDevice,serviceId);bool serviceChanged=false;for(const auto& d:snapshot.devices)if(d.id==serviceDevice)for(const auto& service:d.services)if(service.id==serviceId)serviceChanged=service.enabled!=serviceBefore;check("ui_service_toggle_exact_state",serviceChanged);
        check("ui_diagnostics_authorized_target",!networkDevice.empty()&&diagnoseNetwork(networkDevice));

        // Refresh preserves editing state, and actual child drawers retain the table.
        focus.select(1);views[1].selected.clear();views[1].query.clear();settings.contextCollapsed=false;narrowContextOpen=layout.width<900.f;rebuild();SetFocus(search);SetWindowTextW(search,L"Windows");SendMessageW(search,EM_SETSEL,2,4);rebuild();DWORD a{},b{};SendMessageW(search,EM_GETSEL,reinterpret_cast<WPARAM>(&a),reinterpret_cast<LPARAM>(&b));check("search_focus_caret_survive_rebuild",GetFocus()==search&&windowText(search)==L"Windows"&&a==2&&b==4);
        SetWindowTextW(search,L"");narrowContextOpen=false;selectDevice("ws-anna");views[1].tab="terminal";rebuild();SetFocus(input);SetWindowTextW(input,L"uname");SendMessageW(input,EM_SETSEL,1,3);rebuild();SendMessageW(input,EM_GETSEL,reinterpret_cast<WPARAM>(&a),reinterpret_cast<LPARAM>(&b));check("terminal_draft_caret_survive_rebuild",GetFocus()==input&&windowText(input)==L"uname"&&a==1&&b==3);
        views[1].selected.clear();views[1].query.clear();rebuild();if(!tableRows.empty())ListView_SetItemState(list,0,LVIS_SELECTED|LVIS_FOCUSED,LVIS_SELECTED|LVIS_FOCUSED);const auto chosenRow=selectedRow();
        WINDOWPLACEMENT savedPlacement{sizeof(savedPlacement)};GetWindowPlacement(window,&savedPlacement);MONITORINFO work{sizeof(work)};GetMonitorInfoW(MonitorFromWindow(window,MONITOR_DEFAULTTONEAREST),&work);SetWindowPos(window,nullptr,0,0,std::min(static_cast<int>(820*dpi/96),static_cast<int>(work.rcWork.right-work.rcWork.left)),std::min(static_cast<int>(650*dpi/96),static_cast<int>(work.rcWork.bottom-work.rcWork.top)),SWP_NOMOVE|SWP_NOZORDER|SWP_NOACTIVATE);narrowContextOpen=true;rebuild();
        check("narrow_context_native_overlay",layout.context_overlay&&IsWindowVisible(contextPanel)&&GetParent(search)==contextPanel&&GetWindow(window,GW_CHILD)==contextPanel);
        check("context_overlay_preserves_main_selection",!chosenRow.empty()&&selectedRow()==chosenRow&&GetParent(list)==window&&!IsWindowEnabled(list));
        SetFocus(search);MSG tabMessage{};tabMessage.message=WM_KEYDOWN;tabMessage.wParam=VK_TAB;key(tabMessage);check("context_tab_focus_contained",IsChild(contextPanel,GetFocus()));
        toggleZephyr();check("zephyr_native_child",IsWindowVisible(panel)&&GetWindow(window,GW_CHILD)==panel);key(tabMessage);check("zephyr_tab_focus_contained",IsChild(panel,GetFocus())&&!IsWindowEnabled(search)&&!IsWindowEnabled(list));toggleZephyr();check("zephyr_retains_context",narrowContextOpen&&selectedRow()==chosenRow);narrowContextOpen=false;SetWindowPlacement(window,&savedPlacement);rebuild();

        // A server error still carries trusted expiry state; an old epoch's
        // local revocation cannot hide a new model's reused synthetic ID.
        std::int64_t now=1000000000;core=em::Core(em::Mode::Demo,em::Role::Employee,[&now]{return now;});applySnapshot(core.snapshot(),true);focus.select(0);auto expiredRequest=execute("session.request","ws-anna");now+=5*60*1000+1;auto expiredConsent=execute("session.consent",expiredRequest.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});bool stoppedProjection=false;for(const auto& session:snapshot.sessions)if(session.id==expiredRequest.sessionId)stoppedProjection=session.status=="stopped";check("failure_snapshot_applies_expiry",!expiredConsent.ok&&stoppedProjection);
        auto activeRequest=execute("session.request","ws-anna");execute("session.consent",activeRequest.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});now+=60*60*1000+1;const bool wasQa=qa;qa=false;refreshSnapshot();qa=wasQa;check("periodic_snapshot_expires_active_session",activeSessions()==0);
        core=em::Core(em::Mode::Demo,em::Role::Employee);applySnapshot(core.snapshot(),true);auto oldRequest=execute("session.request","ws-anna");execute("session.consent",oldRequest.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});stopAll();check("local_stop_gate_is_recorded",locallyRevoked(oldRequest.sessionId));
        core=em::Core(em::Mode::Demo,em::Role::Employee);applySnapshot(core.snapshot(),true);auto newRequest=execute("session.request","ws-anna");check("new_instance_reused_session_id_not_revoked",newRequest.ok&&newRequest.sessionId==oldRequest.sessionId&&!locallyRevoked(newRequest.sessionId));execute("session.consent",newRequest.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});
        core=em::Core(em::Mode::Demo,em::Role::Employee);const bool stopAcknowledged=stopAll();check("failed_stop_preserves_local_gate_and_error",!stopAcknowledged&&activeSessions()==0&&stopPending("ws-anna")&&banner.find("не подтвердил")!=std::string::npos);applySnapshot(core.snapshot(),true);

        settings.theme="light";applyTheme();UpdateWindow(window);check("daylight",theme.base==0xF1F4F8);settings.theme="dark";applyTheme();
        ShowWindow(window,SW_MAXIMIZE);check("maximize",IsZoomed(window));ShowWindow(window,SW_MINIMIZE);check("minimize",IsIconic(window));ShowWindow(window,SW_RESTORE);toggleFullscreen();check("fullscreen",fullscreen&&(GetWindowLongPtrW(window,GWL_STYLE)&WS_CAPTION)==0);toggleFullscreen();check("window_restored",!fullscreen);
        check("tray_created",agent.trayVisible());check("tray_hide",agent.hideToTray()&&!IsWindowVisible(window));agent.showWindow();check("tray_restore",IsWindowVisible(window));
        core.setMode(em::Mode::Live);applySnapshot(core.snapshot(),true);check("live_fail_closed",snapshot.devices.empty()&&!snapshot.connected);core.setMode(em::Mode::Demo);core.setRole(em::Role::Admin);applySnapshot(core.snapshot(),true);focus.select(0);rebuild();
        bool passed=std::all_of(checks.begin(),checks.end(),[](const auto& item){return item.second;});if(!qaPath.empty()){std::ofstream out(std::filesystem::path(w(qaPath)),std::ios::binary);out<<"{\n  \"application\": \"EmergMesh Companion 0.4.0\",\n  \"nativeWindows\": true,\n  \"dpi\": "<<dpi<<",\n  \"checks\": [\n";for(size_t i=0;i<checks.size();++i)out<<"    {\"name\": \""<<checks[i].first<<"\", \"pass\": "<<(checks[i].second?"true":"false")<<"}"<<(i+1<checks.size()?",":"")<<"\n";out<<"  ],\n  \"passed\": "<<(passed?"true":"false")<<"\n}\n";out.flush();out.close();if(!out.good())passed=false;}
        banner=passed?"Native Windows self-test: PASS":"Native Windows self-test: FAIL";rebuild();UpdateWindow(window);PostMessageW(window,QaMessage+1,passed?0:2,0);
    }
};
} // namespace

int WINAPI wWinMain(HINSTANCE instance,HINSTANCE,PWSTR,int show){
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);HRESULT com=CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED);if(FAILED(com))return 1;
    int result=1;try{
        int count{};LPWSTR* args=CommandLineToArgvW(GetCommandLineW(),&count);std::filesystem::path profile;std::string qaFile;bool minimized=false;
        if(!args)throw std::runtime_error("Command line unavailable");
        for(int i=1;i<count;i++){if(std::wstring_view(args[i])==L"--profile"&&i+1<count)profile=args[++i];else if(std::wstring_view(args[i])==L"--self-test"&&i+1<count)qaFile=s(args[++i]);else if(std::wstring_view(args[i])==L"--minimized"||std::wstring_view(args[i])==L"--autostart")minimized=true;}
        LocalFree(args);if(profile.empty()){auto marker=std::filesystem::path(os::executablePath()).parent_path()/L"portable.mode";if(std::filesystem::exists(marker))profile=marker.parent_path()/L"data";}
        Application app(profile);app.instance=instance;app.qa=!qaFile.empty();app.qaPath=qaFile;
        if(app.initialize(show)){if(minimized)app.agent.hideToTray();MSG message{};int status{};while((status=GetMessageW(&message,nullptr,0,0))>0){try{if(app.key(message))continue;if(!IsDialogMessageW(app.window,&message)){TranslateMessage(&message);DispatchMessageW(&message);}}catch(const std::exception& error){app.recordFault(error.what());}catch(...){app.recordFault(nullptr);}}result=status<0?1:static_cast<int>(message.wParam);}
    }catch(const std::exception& error){MessageBoxW(nullptr,w(error.what()).c_str(),L"EmergMesh Companion",MB_ICONERROR|MB_OK);}CoUninitialize();return result;
}
