// SPDX-License-Identifier: GPL-2.0-only
// Windows-native tests. All writes use a unique temporary profile and synthetic credential.
#include "emergmesh/platform.hpp"
#include <shellapi.h>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <fstream>
#include <functional>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>
#include <vector>

namespace p=emergmesh::platform;
namespace {
int passed=0,failed=0;
void require(bool condition,const std::string& message){if(!condition)throw std::runtime_error(message);}
void run(const char* name,const std::function<void()>& test){try{test();++passed;std::cout<<"PASS "<<name<<'\n';}catch(const std::exception& e){++failed;std::cerr<<"FAIL "<<name<<": "<<e.what()<<'\n';}}
std::string read(const std::filesystem::path& path){std::ifstream stream(path,std::ios::binary);return {std::istreambuf_iterator<char>(stream),std::istreambuf_iterator<char>()};}
void write(const std::filesystem::path& path,std::string_view text){std::ofstream stream(path,std::ios::binary|std::ios::trunc);stream.write(text.data(),static_cast<std::streamsize>(text.size()));if(!stream)throw std::runtime_error("Cannot write isolated test fixture.");}
struct TestWindow {
    HWND value{};
    TestWindow(){WNDCLASSW c{};c.lpfnWndProc=DefWindowProcW;c.hInstance=GetModuleHandleW(nullptr);c.lpszClassName=L"EmergMeshPlatformTestWindow";RegisterClassW(&c);value=CreateWindowExW(WS_EX_TOOLWINDOW,c.lpszClassName,L"EmergMesh isolated platform test",WS_OVERLAPPEDWINDOW,120,120,900,650,nullptr,nullptr,c.hInstance,nullptr);if(!value)throw std::runtime_error("Cannot create isolated native test window.");}
    ~TestWindow(){if(value&&IsWindow(value))DestroyWindow(value);UnregisterClassW(L"EmergMeshPlatformTestWindow",GetModuleHandleW(nullptr));}
};
struct Cleanup {
    p::Agent& agent;std::filesystem::path path;
    ~Cleanup(){agent.shutdown();std::string error;agent.eraseCredential("platform-test-synthetic",&error);std::error_code ec;std::filesystem::remove_all(path,ec);}
};
}

int main(){
    try{
        const auto suffix=L"EmergMesh-PlatformTests-"+std::to_wstring(GetCurrentProcessId())+L"-"+std::to_wstring(GetTickCount64());
        const auto profile=std::filesystem::temp_directory_path()/suffix;
        require(!std::filesystem::exists(profile),"Isolated profile unexpectedly exists.");
        p::Agent agent(profile);Cleanup cleanup{agent,profile};
        const auto settingsFile=profile/L"settings.ini";
        run("utf8_cyrillic_roundtrip_and_invalid_rejection",[]{const std::string value="Настройки · EmerгMesh · 世界";require(p::wideToUtf8(p::utf8ToWide(value))==value,"UTF-8 round trip differs.");bool rejected=false;try{(void)p::utf8ToWide(std::string("\xC0\xAF",2));}catch(const std::exception&){rejected=true;}require(rejected,"Overlong UTF-8 was accepted.");rejected=false;try{(void)p::utf8ToWide(std::string("a\0b",3));}catch(const std::exception&){rejected=true;}require(rejected,"Embedded NUL was accepted.");});
        run("missing_settings_read_is_non_mutating",[&]{std::string warning;const auto s=agent.loadSettings(&warning);require(warning.empty(),"Missing settings produced a warning.");require(s.theme=="dark"&&s.role=="admin"&&s.mode=="demo","Defaults differ.");require(!std::filesystem::exists(profile),"Loading missing settings created a directory.");});
        run("settings_roundtrip_and_no_implicit_autostart",[&]{p::Settings s;s.theme="light";s.role="lead";s.mode="live";s.contextWidth=312;s.contextCollapsed=true;s.compact=true;s.reducedMotion=true;s.notifications=false;s.sound=true;s.volume=.42;s.dnd=true;s.autostart=true;s.minimizeToTray=false;s.endpoint="https://example.test/узлы";s.windowplacement={true,-1500,100,1000,700,144,true};const bool before=agent.autostartEnabled();std::string error;require(agent.saveSettings(s,&error),error);const auto loaded=agent.loadSettings(&error);require(error.empty(),"Saved settings could not be parsed.");require(loaded.theme==s.theme&&loaded.role==s.role&&loaded.mode==s.mode&&loaded.endpoint==s.endpoint,"UTF-8 string preference mismatch.");require(loaded.contextWidth==312&&loaded.contextCollapsed&&loaded.compact&&loaded.reducedMotion&&!loaded.notifications&&loaded.sound&&loaded.dnd&&!loaded.minimizeToTray,"Boolean/integer preference mismatch.");require(std::abs(loaded.volume-.42)<.00001,"Volume mismatch.");require(loaded.windowplacement.valid&&loaded.windowplacement.x==-1500&&loaded.windowplacement.dpi==144&&loaded.windowplacement.maximized,"Window placement mismatch.");require(agent.autostartEnabled()==before&&loaded.autostart==before,"Saving preferences changed or invented the Run entry.");});
        run("invalid_settings_do_not_replace_last_valid_file",[&]{const auto before=read(settingsFile);std::string error;p::Settings s;s.volume=std::numeric_limits<double>::quiet_NaN();require(!agent.saveSettings(s,&error)&&!error.empty(),"Nonfinite volume accepted.");s=p::Settings{};s.contextWidth=0;require(!agent.saveSettings(s,&error),"Invalid panel width accepted.");s=p::Settings{};s.endpoint="https://user:password@example.test/api";require(!agent.saveSettings(s,&error),"Endpoint credentials accepted.");s.endpoint="https://example.test/api?token=synthetic";require(!agent.saveSettings(s,&error),"Endpoint query accepted.");s.endpoint="http://example.test/api";require(!agent.saveSettings(s,&error),"Non-loopback HTTP accepted.");require(read(settingsFile)==before,"Invalid save changed the original file.");});
        run("loopback_endpoint_acceptance",[&]{p::Settings s;s.endpoint="http://127.0.0.1:8765/api";std::string error;require(agent.saveSettings(s,&error),error);require(agent.loadSettings(&error).endpoint==s.endpoint,"Loopback endpoint changed.");});
        run("corrupt_settings_fallback_preserves_evidence",[&]{const std::string invalid="format=1\ntheme=dark\ntheme=light\n";write(settingsFile,invalid);std::string warning;const auto s=agent.loadSettings(&warning);require(!warning.empty()&&s.theme=="dark","Corrupt settings were not reported/defaulted.");require(read(settingsFile)==invalid,"Load silently rewrote corrupt settings.");require(agent.saveSettings(p::Settings{},&warning),"Could not restore isolated test settings.");});
        run("oversized_settings_rejected",[&]{const std::string oversized(65537,'x');write(settingsFile,oversized);std::string warning;const auto s=agent.loadSettings(&warning);require(!warning.empty()&&s.mode=="demo","Oversized settings were accepted.");require(read(settingsFile).size()==65537,"Load changed oversized evidence.");require(agent.saveSettings(p::Settings{},&warning),"Could not restore isolated test settings.");});
        run("atomic_replace_failure_preserves_previous_settings",[&]{const auto before=read(settingsFile);HANDLE lock=CreateFileW(settingsFile.c_str(),GENERIC_READ,FILE_SHARE_READ,nullptr,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,nullptr);require(lock!=INVALID_HANDLE_VALUE,"Cannot open isolated lock fixture.");p::Settings s;s.theme="light";std::string error;const bool saved=agent.saveSettings(s,&error);CloseHandle(lock);require(!saved&&!error.empty(),"Replacement unexpectedly bypassed denied sharing.");require(read(settingsFile)==before,"Failed replacement lost old settings.");require(agent.saveSettings(s,&error),"Atomic replacement did not recover after releasing file lock.");});
        run("monitor_clamp_offscreen_and_negative_coordinates",[]{const RECT work{-1920,40,0,1080};const auto s=p::clampWindowPlacement({true,99999,99999,1280,820,96,false},work,96);require(s.x>=work.left&&s.y>=work.top&&s.x+s.width<=work.right&&s.y+s.height<=work.bottom,"Offscreen placement escaped work area.");require(s.x<0,"Negative-coordinate monitor was ignored.");});
        run("monitor_clamp_dpi_and_small_work_area",[]{const RECT work{0,0,2560,1440};const auto s=p::clampWindowPlacement({true,40,40,800,600,96,false},work,144);require(s.dpi==144&&s.width==1200&&s.height==900,"DPI size scaling differs.");const auto tiny=p::clampWindowPlacement(s,RECT{0,0,320,240},192);require(tiny.width==320&&tiny.height==240&&tiny.x==0&&tiny.y==0,"Small work area clips the window.");});
        run("credential_manager_roundtrip_isolated_and_cleaned",[&]{std::string error;const std::string scope="platform-test-synthetic";require(agent.eraseCredential(scope,&error),"Cannot clear isolated synthetic target.");require(!agent.readCredential(scope,&error)&&error.empty(),"Synthetic target was not absent.");std::vector<std::uint8_t> secret{0x45,0x4d,0x2d,0x54,0x45,0x53,0x54,0,0x7f,0xff};require(agent.writeCredential(scope,"synthetic-user",secret,&error),error);auto loaded=agent.readCredential(scope,&error);require(loaded&&error.empty()&&loaded->username=="synthetic-user"&&loaded->secret==secret,"Credential Manager round trip differs.");p::Agent other(profile/L"other-profile");require(other.credentialTarget(scope)!=agent.credentialTarget(scope),"Profiles share a credential namespace.");require(!other.readCredential(scope,&error)&&error.empty(),"Other profile read the synthetic credential.");loaded->clear();require(loaded->secret.empty(),"Secret clear failed.");require(agent.eraseCredential(scope,&error),"Cannot delete isolated synthetic credential.");require(!agent.readCredential(scope,&error)&&error.empty(),"Synthetic credential remained after cleanup.");});
        run("credential_validation_and_namespaces",[&]{std::string error;const std::vector<std::uint8_t> empty;require(!agent.writeCredential("platform-test-synthetic","synthetic",empty,&error),"Empty credential accepted.");bool rejected=false;try{(void)agent.credentialTarget("\ninvalid");}catch(const std::exception&){rejected=true;}require(rejected,"Control characters accepted in target.");require(agent.credentialTarget("backend").starts_with(L"EmergMesh.Companion/"),"Credential target lacks fixed app prefix.");require(agent.autostartValueName().starts_with(L"EmergMeshCompanion.Profile."),"Test uses production Run name.");});
        run("native_window_tray_callbacks_and_cleanup",[&]{TestWindow window;int opened=0;p::Settings s;s.dnd=true;agent.setPreferences(s);std::string error;const bool tray=agent.initialize(window.value,GetModuleHandleW(nullptr),LoadIconW(nullptr,IDI_APPLICATION),{[&]{++opened;},{},{}},&error);std::cout<<"CAPABILITY notification_area="<<(tray?"available":"unavailable")<<'\n';require(tray||!error.empty(),"Unavailable tray had no diagnostic.");LRESULT result=99;require(agent.handleMessage(p::Agent::TrayMessage,0,NIN_SELECT,result)&&result==0&&opened==1,"Native tray activation callback failed.");require(!agent.notify("Synthetic test","Suppressed by DND"),"DND emitted a native notification.");const auto placement=p::captureWindowPlacement(window.value);require(placement.valid&&placement.width>0&&placement.height>0,"Native window placement capture failed.");require(p::dpiForWindow(window.value)>=48,"Native DPI query invalid.");agent.shutdown();require(!agent.trayVisible(),"Tray icon remained after shutdown.");});
        run("settings_file_contains_no_credential_material",[&]{const auto contents=read(settingsFile);require(contents.find("synthetic-user")==std::string::npos&&contents.find("EM-TEST")==std::string::npos,"Credentials entered the settings file.");require(contents.find("format=1")!=std::string::npos,"Settings format missing.");});
        std::string cleanupError;const bool credentialRemoved=agent.eraseCredential("platform-test-synthetic",&cleanupError);require(credentialRemoved,"Synthetic credential cleanup failed.");
        std::cout<<"RESULT passed="<<passed<<" failed="<<failed<<"; autostart registry was not modified; synthetic credential deleted\n";
        return failed?1:0;
    }catch(const std::exception& e){std::cerr<<"PLATFORM_TEST_SETUP_FAILED: "<<e.what()<<'\n';return 2;}
}
