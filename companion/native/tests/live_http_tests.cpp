#include "emergmesh/live.hpp"
#include "emergmesh/personal_workspace.hpp"
#include <windows.h>
#include <chrono>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <thread>

using namespace emergmesh;
namespace {
void require(bool condition, const char* message) { if (!condition) throw std::runtime_error(message); }
template<class Predicate> Snapshot waitFor(ITransport& transport, Predicate predicate) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(12);
    do { auto snapshot = transport.snapshot(Role::Admin); if (predicate(snapshot)) return snapshot; std::this_thread::sleep_for(std::chrono::milliseconds(5)); } while (std::chrono::steady_clock::now() < deadline);
    throw std::runtime_error("Gateway phase timed out");
}
void phase(const char* name) { std::cout << "{\"phase\":\"" << name << "\"}" << std::endl; }
}
int main(int argc, char** argv) {
    std::string report;
    try {
        std::string endpoint; bool once = false;
        for (int i=1;i<argc;++i) {
            const std::string arg=argv[i];
            if(arg=="--endpoint"&&i+1<argc)endpoint=argv[++i];
            else if(arg=="--report"&&i+1<argc)report=argv[++i];
            else if(arg=="--once")once=true;
            else throw std::runtime_error("Invalid test arguments");
        }
        require(endpoint.starts_with("http://127.0.0.1:"),"Only isolated literal loopback accepted by test runner");
        const auto size = GetEnvironmentVariableA("EM_R05_TEST_TOKEN", nullptr, 0);
        require(size > 1 && size <= 2049,"Private test credential environment missing");
        GatewayCredential credential; credential.bytes.resize(size);
        const auto copied=GetEnvironmentVariableA("EM_R05_TEST_TOKEN",reinterpret_cast<char*>(credential.bytes.data()),size);
        SetEnvironmentVariableA("EM_R05_TEST_TOKEN",nullptr);
        require(copied+1==size,"Test credential read changed");credential.bytes.resize(copied);
        std::size_t checks=0;
        auto provider = [&credential] { return GatewayCredential(credential.bytes); };
        for(const auto& bad : {"http://example.invalid/r05","https://user:password@example.invalid/r05","https://example.invalid/r05?q=1","https://example.invalid/r05#fragment"}) {
            bool refused=false;try{(void)makeWinHttpGateway(bad,provider,true);}catch(const std::invalid_argument&){refused=true;}
            require(refused,"Unsafe endpoint refused before I/O");++checks;
        }
        auto channel=makeWinHttpGateway(endpoint,provider,true);
        auto deniedWrite=channel->request(R"({"version":1,"kind":"workspace.freeze"})",{});
        require(deniedWrite.error=="read_only_transport","Mutating envelope rejected before socket");++checks;
        auto transport=makeR05Transport({endpoint,true,100,800},channel);
        auto snapshot=waitFor(*transport,[](const auto& x){return x.connected;});
        require(snapshot.mode==Mode::Live&&snapshot.sourceIsolatedLab&&snapshot.workspaces.size()==2,"Actual WinHTTP scoped list");++checks;
        require(snapshot.devices.empty()&&snapshot.people.empty()&&snapshot.persona.grants.empty(),"No false device/identity data");++checks;
        require(snapshot.workspaces[0].id=="lab-workspace-a"&&snapshot.workspaces[0].epoch==7&&snapshot.workspaces[0].desiredActive,"Exact R05 desired state");++checks;
        phase("connected");
        if(!once) {
            snapshot=waitFor(*transport,[](const auto& x){return x.connected&&x.workspaces.empty();});
            auto personal=personalWorkspaceView(snapshot,true,true);
            require(personal.authorized&&personal.status==PersonalWorkspaceStatus::Empty,"Actual WinHTTP empty assignment is authorized");++checks;phase("empty");
            snapshot=waitFor(*transport,[](const auto& x){return x.connected&&x.workspaces.size()==1;});
            personal=personalWorkspaceView(snapshot,true,true);
            require(personal.status==PersonalWorkspaceStatus::Single&&personal.workspaces.front().id=="lab-workspace-b"&&!personal.workspaces.front().desiredActive,"Actual WinHTTP single assignment preserves desired state");++checks;
            require(!transport->can(Role::Admin,"workspace.power.start","lab-workspace-b")&&!transport->can(Role::Admin,"session.request","lab-workspace-b"),"Personal view cannot invent power or desktop capabilities");++checks;phase("single");
            snapshot=waitFor(*transport,[](const auto& x){return x.connected&&x.workspaces.size()==2;});
            require(personalWorkspaceView(snapshot,true,true).status==PersonalWorkspaceStatus::Multiple,"Actual WinHTTP multiple assignments");++checks;phase("multiple");
            snapshot=waitFor(*transport,[](const auto& x){return !x.connected&&x.sources.front().message=="denied";});
            require(snapshot.workspaces.empty()&&snapshot.sourceObservedAt==0,"Actual revocation clears list");++checks;phase("revoked");
            require(personalWorkspaceView(snapshot,true,true).status==PersonalWorkspaceStatus::Denied,"Denial is distinct from empty assignment");++checks;
            snapshot=waitFor(*transport,[](const auto& x){return x.connected;});
            require(snapshot.workspaces.size()==2,"Fresh authority recovers over actual network");++checks;phase("recovered");
        }
        const auto stopStart=std::chrono::steady_clock::now();transport->stop();
        require(!transport->snapshot(Role::Admin).connected&&transport->snapshot(Role::Admin).workspaces.empty(),"Local stop fences projection");++checks;
        require(personalWorkspaceView(transport->snapshot(Role::Admin),true,false).status==PersonalWorkspaceStatus::SignedOut,"Personal entry remains stopped");++checks;
        transport.reset();channel.reset();credential.clear();
        const auto stopMs=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-stopStart).count();
        const std::string result="{\"ok\":true,\"checks\":"+std::to_string(checks)+",\"realWinHTTP\":true,\"isolatedLab\":true,\"revocationTested\":"+(once?"false":"true")+",\"stopMs\":"+std::to_string(stopMs)+"}";
        if(!report.empty()){std::ofstream file(report,std::ios::binary);file<<result<<'\n';require(static_cast<bool>(file),"Report write failed");}
        std::cout<<result<<'\n';return 0;
    }catch(const std::exception&){
        SetEnvironmentVariableA("EM_R05_TEST_TOKEN",nullptr);
        // Fixed diagnostic: neither token nor arbitrary network error is emitted.
        const char* result="{\"ok\":false,\"error\":\"live_http_test_failed\"}";
        if(!report.empty()){std::ofstream file(report);file<<result<<'\n';}std::cerr<<result<<'\n';return 1;
    }
}
