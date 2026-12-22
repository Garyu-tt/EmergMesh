// SPDX-License-Identifier: GPL-2.0-only
#pragma once
#include <windows.h>
#include <mmsystem.h>
#include <algorithm>
#include <array>
#include <filesystem>
#include <string>
#include <string_view>
#include <vector>
#include <sstream>

namespace emergmesh {
// R02 deadline adapter: native UI owns the headless worker's whole lifetime.
// No shell, no credential in argv, no launch before explicit user action.
class VoiceModule {
    HANDLE process_{}, job_{}, input_{}, output_{}, mutex_{};
    std::string pending_;
    std::string state_{"off"};
    std::array<bool,2> requested_{}, confirmed_{};
    static void close(HANDLE& h) noexcept {if(h && h!=INVALID_HANDLE_VALUE) CloseHandle(h);h=nullptr;}
    static std::filesystem::path envPath(const wchar_t* key) {
        DWORD n=GetEnvironmentVariableW(key,nullptr,0);
        if(!n||n>32768)return {};
        std::wstring b(n,L'\0');DWORD v=GetEnvironmentVariableW(key,b.data(),n);
        if(!v||v>=n)return {};b.resize(v);return b;
    }
    static std::filesystem::path executableDir(){
        std::wstring p(32768,L'\0');DWORD n=GetModuleFileNameW(nullptr,p.data(),static_cast<DWORD>(p.size()));
        if(!n||n>=p.size())return {};p.resize(n);return std::filesystem::path(p).parent_path();
    }
    static std::wstring quote(const std::filesystem::path& p){return L"\""+p.wstring()+L"\"";}
    static bool lang(const std::string& s){return s=="en"||s=="ru"||s=="uk";}
    static std::wstring widen(const std::string& s){return std::wstring(s.begin(),s.end());}
    bool fail(std::string reason){stop();state_=std::move(reason);return false;}
    bool launch() {
        auto root=envPath(L"USERPROFILE")/L"EmergMeshAudio-R01"/L"r02";
        auto python=root/L".venv"/L"Scripts"/L"python.exe";
        auto script=executableDir()/L"voice_backend.py";
        std::error_code ec;
        if(!std::filesystem::is_regular_file(python,ec)||!std::filesystem::is_regular_file(script,ec))return fail("missing");
        mutex_=CreateMutexW(nullptr,FALSE,L"Local\\EmergMesh.Voice.R02.Owner");
        const DWORD mutexResult=GetLastError();
        if(!mutex_||mutexResult==ERROR_ALREADY_EXISTS)return fail("busy");
        job_=CreateJobObjectW(nullptr,nullptr);
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION lim{};
        lim.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if(!job_||!SetInformationJobObject(job_,JobObjectExtendedLimitInformation,&lim,sizeof(lim)))return fail("launch_error");
        SECURITY_ATTRIBUTES sa{sizeof(sa),nullptr,TRUE};
        HANDLE childIn{},childOut{};
        if(!CreatePipe(&childIn,&input_,&sa,0)||!CreatePipe(&output_,&childOut,&sa,0)||
           !SetHandleInformation(input_,HANDLE_FLAG_INHERIT,0)||!SetHandleInformation(output_,HANDLE_FLAG_INHERIT,0)){
            close(childIn);close(childOut);return fail("launch_error");
        }
        SIZE_T bytes=0;InitializeProcThreadAttributeList(nullptr,1,0,&bytes);
        if(!bytes||bytes>65536){close(childIn);close(childOut);return fail("launch_error");}
        std::vector<unsigned char> attr(bytes);
        auto list=reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attr.data());
        if(!InitializeProcThreadAttributeList(list,1,0,&bytes)){close(childIn);close(childOut);return fail("launch_error");}
        HANDLE handles[]={childIn,childOut};
        const bool attrs=UpdateProcThreadAttribute(list,0,PROC_THREAD_ATTRIBUTE_HANDLE_LIST,handles,sizeof(handles),nullptr,nullptr)!=FALSE;
        STARTUPINFOEXW si{};si.StartupInfo.cb=sizeof(si);si.StartupInfo.dwFlags=STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput=childIn;si.StartupInfo.hStdOutput=childOut;si.StartupInfo.hStdError=childOut;si.lpAttributeList=list;
        std::wstring cmd=quote(python)+L" -I -B -u "+quote(script);
        for(auto& l:languages){if(!lang(l)){DeleteProcThreadAttributeList(list);close(childIn);close(childOut);return fail("config_error");}cmd+=L" "+widen(l);}
        PROCESS_INFORMATION pi{};
        const bool created=attrs&&CreateProcessW(python.c_str(),cmd.data(),nullptr,nullptr,TRUE,
            CREATE_NO_WINDOW|CREATE_SUSPENDED|EXTENDED_STARTUPINFO_PRESENT,nullptr,root.c_str(),&si.StartupInfo,&pi);
        DeleteProcThreadAttributeList(list);close(childIn);close(childOut);
        if(!created)return fail("launch_error");
        if(!AssignProcessToJobObject(job_,pi.hProcess)||ResumeThread(pi.hThread)==DWORD(-1)){
            TerminateProcess(pi.hProcess,1);close(pi.hThread);close(pi.hProcess);return fail("launch_error");
        }
        process_=pi.hProcess;close(pi.hThread);state_="starting";return true;
    }
    bool send(){
        if(!input_)return false;
        std::string command="SET "+std::to_string(requested_[0])+" "+std::to_string(requested_[1])+"\n";
        DWORD written=0;
        return WriteFile(input_,command.data(),static_cast<DWORD>(command.size()),&written,nullptr)&&written==command.size();
    }
    void line(std::string_view v){
        if(v=="EMVOICE ERROR"){state_="backend_error";return;}
        if(!v.starts_with("EMVOICE STATE "))return;
        std::istringstream s{std::string(v.substr(14))};
        std::string network,a,b,extra;s>>network>>a>>b;
        if(s>>extra)return;
        if(network=="missing_token"||network=="invalid_tls_configuration"||network=="retry_exhausted"||network=="stopped"){state_="backend_error";confirmed_={};return;}
        if(network!="connected"&&network!="ready"&&network!="connecting"&&network!="disconnected"&&network!="reconnecting"&&network!="failed")return;
        if((a!="Muted"&&a!="Translated")||(b!="Muted"&&b!="Translated"))return;
        state_=network;confirmed_={a=="Translated",b=="Translated"};
    }
public:
    // Incoming source/target, outgoing source/target. Fixed while worker lives.
    std::array<std::string,4> languages{"en","ru","ru","en"};
    VoiceModule()=default;VoiceModule(const VoiceModule&)=delete;VoiceModule& operator=(const VoiceModule&)=delete;
    ~VoiceModule(){stop();}
    bool running() const noexcept{return process_!=nullptr;}
#ifdef EM_VOICE_MODULE_TEST
    // Only a bounded QA probe; never enables capture or playback.
    bool startMutedForTest(){
        if(running())return false;
        requested_={};
        if(!launch())return false;
        if(!send())return fail("backend_error");
        return true;
    }
#endif

    bool previewAvailable(bool translated) const {
        std::error_code ec;
        return std::filesystem::is_regular_file(executableDir()/(translated?L"demo-ru-virtual-output.wav":L"demo-en-input.wav"),ec);
    }
    bool preview(bool translated) {
        if(running()||!previewAvailable(translated))return false;
        const auto file=executableDir()/(translated?L"demo-ru-virtual-output.wav":L"demo-en-input.wav");
        return PlaySoundW(file.c_str(),nullptr,SND_FILENAME|SND_ASYNC|SND_NODEFAULT)!=FALSE;
    }
    void stopPreview() noexcept {PlaySoundW(nullptr,nullptr,0);}
    bool requested(size_t i)const noexcept{return requested_[i];}
    bool confirmed(size_t i)const noexcept{return confirmed_[i];}
    const std::string& state()const noexcept{return state_;}
    bool set(size_t i,bool enabled){
        if(i>1)return false;
        if(enabled)stopPreview();
        requested_[i]=enabled;
        if(!requested_[0]&&!requested_[1]){stop();return true;}
        if(!running()){
            const auto desired=requested_;
            if(!launch())return false;
            requested_=desired;
        }
        if(!send())return fail("backend_error");
        return true;
    }
    void stop() noexcept {
        stopPreview();requested_={};confirmed_={};close(input_);
        // EOF asks the worker to mute and release its own audio devices.
        // The private job is the fail-closed bound even if the child hangs.
        if(process_&&WaitForSingleObject(process_,150)==WAIT_TIMEOUT&&job_)TerminateJobObject(job_,0);
        close(job_);close(process_);close(output_);close(mutex_);
        pending_.clear();state_="off";
    }
    bool poll(){
        auto old=state_;auto previous=confirmed_;
        if(!process_)return false;
        for(int i=0;i<16;++i){
            DWORD available=0;if(!PeekNamedPipe(output_,nullptr,0,nullptr,&available,nullptr)||!available)break;
            char b[1024];DWORD got=0;if(!ReadFile(output_,b,(std::min)(available,DWORD(sizeof(b))),&got,nullptr)||!got)break;
            pending_.append(b,got);
            size_t end=0;while((end=pending_.find('\n'))!=std::string::npos){auto row=pending_.substr(0,end);pending_.erase(0,end+1);if(!row.empty()&&row.back()=='\r')row.pop_back();line(row);}
            if(pending_.size()>4096)pending_.clear();
        }
        if(WaitForSingleObject(process_,0)==WAIT_OBJECT_0){stop();state_="backend_error";}
        return old!=state_||previous!=confirmed_;
    }
};
}
