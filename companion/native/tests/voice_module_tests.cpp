// SPDX-License-Identifier: GPL-2.0-only
#define EM_VOICE_MODULE_TEST
#include "emergmesh/voice_module.hpp"
#include <chrono>
#include <thread>
#include <iostream>
int main(){
    emergmesh::VoiceModule module;
    const bool started=module.startMutedForTest();
    bool connected=false, muted=false;
    const auto until=std::chrono::steady_clock::now()+std::chrono::seconds(25);
    while(started&&std::chrono::steady_clock::now()<until){
        module.poll();
        if(module.state()=="connected"||module.state()=="ready"){
            connected=true;
            muted=!module.requested(0)&&!module.requested(1)&&!module.confirmed(0)&&!module.confirmed(1);
            break;
        }
        if(module.state()=="backend_error"||!module.running())break;
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
    const auto state=module.state();
    module.stop();
    const bool closed=!module.running()&&module.state()=="off";
    std::cout<<"{\"native_owned_launch\":"<<(started?"true":"false")
             <<",\"connected\":"<<(connected?"true":"false")
             <<",\"both_muted\":"<<(muted?"true":"false")
             <<",\"closed\":"<<(closed?"true":"false")
             <<",\"last_state\":\""<<state<<"\"}\n";
    return started&&connected&&muted&&closed?0:1;
}
