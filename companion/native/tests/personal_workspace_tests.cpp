// SPDX-License-Identifier: GPL-2.0-only
#include "emergmesh/personal_workspace.hpp"
#include "emergmesh/live.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <thread>

using namespace emergmesh;
namespace {
std::atomic_size_t checks{0};
void require(bool condition, const char* message) {
    ++checks;
    if (!condition) throw std::runtime_error(message);
}
class Channel final : public IGatewayChannel {
public:
    GatewayReply request(std::string_view envelope, std::stop_token) override {
        std::unique_lock lock(mutex);
        require(envelope == R05ListRequest, "only the real supported list request is sent");
        ++requests; changed.notify_all();
        changed.wait(lock, [&] { return cancelled || !replies.empty(); });
        if (replies.empty()) return {0, {}, "cancelled"};
        auto value = std::move(replies.front()); replies.pop_front(); return value;
    }
    void cancel() noexcept override { std::lock_guard lock(mutex); cancelled = true; changed.notify_all(); }
    void send(GatewayReply value) { std::lock_guard lock(mutex); replies.push_back(std::move(value)); changed.notify_all(); }
    std::mutex mutex; std::condition_variable changed; std::deque<GatewayReply> replies;
    bool cancelled = false; std::size_t requests = 0;
};
// Models a reply already in flight when cancellation wins. It is released by
// the test immediately after the stop gate, without leaving a blocked worker.
class LateChannel final : public IGatewayChannel {
public:
    GatewayReply request(std::string_view, std::stop_token) override {
        std::unique_lock lock(mutex); entered = true; changed.notify_all();
        changed.wait(lock, [&] { return released; }); returned = true; changed.notify_all();
        return {200, R"({"ok":true,"workspaces":[{"workspaceId":"late","epoch":1,"active":true}]})", {}};
    }
    void cancel() noexcept override { std::lock_guard lock(mutex); cancelled = true; changed.notify_all(); }
    void waitEntered() { std::unique_lock lock(mutex); if (!changed.wait_for(lock,std::chrono::seconds(2),[&]{return entered;})) throw std::runtime_error("late request not entered"); }
    void release() { std::lock_guard lock(mutex); released = true; changed.notify_all(); }
    void waitReturned() { std::unique_lock lock(mutex); if (!changed.wait_for(lock,std::chrono::seconds(2),[&]{return returned;})) throw std::runtime_error("late request not returned"); }
    std::mutex mutex; std::condition_variable changed; bool entered{},released{},returned{},cancelled{};
};
template<class Predicate> Snapshot waitFor(ITransport& transport, Predicate predicate) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
    do {
        auto value = transport.snapshot(Role::Admin);
        if (predicate(value)) return value;
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    } while (std::chrono::steady_clock::now() < deadline);
    throw std::runtime_error("personal view phase timed out");
}
void expectStatus(const Snapshot& snapshot, PersonalWorkspaceStatus status, std::size_t rows) {
    const auto view = personalWorkspaceView(snapshot,true,true);
    require(view.status == status, "personal state follows current source evidence");
    require(view.workspaces.size() == rows, "only current authorized rows are exposed");
    require(view.canStop, "local stop stays available during verification and failure");
}
}

int main() {
    try {
        // All startup policy combinations: saved endpoint+credential alone do
        // not switch a Demo profile or an automated QA invocation to Live.
        for (const auto mode : {Mode::Demo,Mode::Live}) for (bool source : {false,true})
        for (bool credential : {false,true}) for (bool automated : {false,true}) {
            const bool expected = mode == Mode::Live && source && credential && !automated;
            require(shouldResumePersonalSource(mode,source,credential,automated) == expected,
                "saved Live resume requires all existing authorization prerequisites");
        }
        Snapshot stale; stale.mode=Mode::Live;stale.connected=true;stale.sourceContract="R05 workspace.list v1";
        stale.sources={{"workspaces",true,{}}};stale.workspaces={{"previous-scope",5,true}};
        auto view=personalWorkspaceView(stale,true,false);
        require(view.status==PersonalWorkspaceStatus::SignedOut&&!view.authorized&&view.workspaces.empty()&&!view.canStop,
            "local cancellation hides an otherwise valid retained snapshot");
        view=personalWorkspaceView(stale,false,true);
        require(view.status==PersonalWorkspaceStatus::NeedsSource&&!view.authorized&&view.workspaces.empty(),
            "a removed endpoint cannot retain prior assignment");
        for (int bad=0;bad<4;++bad) {
            auto source=stale;
            if(bad==0)source.mode=Mode::Demo;
            if(bad==1)source.sourceContract="unreviewed registry";
            if(bad==2)source.sources.front().available=false;
            if(bad==3)source.sources.clear();
            view=personalWorkspaceView(source,true,true);
            require(!view.authorized&&view.workspaces.empty(),"foreign or unavailable evidence never becomes a personal assignment");
        }

        auto channel=std::make_shared<Channel>();
        auto transport=makeR05Transport({"https://gateway.invalid/r05",false,100,800},channel);
        expectStatus(transport->snapshot(Role::Employee),PersonalWorkspaceStatus::Checking,0);
        channel->send({200,R"({"ok":true,"workspaces":[]})",{}});
        auto snapshot=waitFor(*transport,[](const auto& x){return x.connected;});
        expectStatus(snapshot,PersonalWorkspaceStatus::Empty,0);
        require(personalWorkspaceView(snapshot,true,true).authorized,"zero assignments remains an authenticated result");
        channel->send({200,R"({"ok":true,"workspaces":[{"workspaceId":"assigned-a","epoch":7,"active":false}]})",{}});
        snapshot=waitFor(*transport,[](const auto& x){return x.connected&&x.workspaces.size()==1;});
        expectStatus(snapshot,PersonalWorkspaceStatus::Single,1);
        require(snapshot.workspaces.front().id=="assigned-a"&&!snapshot.workspaces.front().desiredActive,
            "single view retains exact ID and desired state without device inference");
        require(snapshot.devices.empty()&&snapshot.sessions.empty()&&snapshot.people.empty(),
            "personal presentation does not manufacture device or session authority");
        channel->send({200,R"({"ok":true,"workspaces":[{"workspaceId":"assigned-a","epoch":7,"active":false},{"workspaceId":"assigned-b","epoch":2,"active":true}]})",{}});
        snapshot=waitFor(*transport,[](const auto& x){return x.connected&&x.workspaces.size()==2;});
        expectStatus(snapshot,PersonalWorkspaceStatus::Multiple,2);
        for(const auto role: {Role::Admin,Role::Manager,Role::Lead,Role::Employee})
        for(const auto action: {"workspace.thaw","workspace.power.start","session.request","device.restart"})
            require(!transport->can(role,action,"assigned-b"),"a UI role does not enable unsupported lifecycle actions");
        channel->send({403,"",{}});
        snapshot=waitFor(*transport,[](const auto& x){return !x.connected&&x.sources.front().message=="denied";});
        expectStatus(snapshot,PersonalWorkspaceStatus::Denied,0);
        require(!personalWorkspaceView(snapshot,true,true).authorized,"denial is not an authenticated empty assignment");
        channel->send({200,R"({"ok":true,"workspaces":[{"workspaceId":"assigned-b","epoch":2,"active":true}]})",{}});
        snapshot=waitFor(*transport,[](const auto& x){return x.connected;});
        expectStatus(snapshot,PersonalWorkspaceStatus::Single,1);
        require(snapshot.workspaces.front().id=="assigned-b","scope reduction removes the previously selected assignment");
        channel->send({0,{},"credential_unavailable"});
        snapshot=waitFor(*transport,[](const auto& x){return !x.connected&&x.sources.front().message=="credential_unavailable";});
        expectStatus(snapshot,PersonalWorkspaceStatus::CredentialRequired,0);
        channel->send({503,R"({"ok":true,"workspaces":[]})",{}});
        snapshot=waitFor(*transport,[](const auto& x){return !x.connected&&x.sources.front().message=="unavailable";});
        expectStatus(snapshot,PersonalWorkspaceStatus::Unavailable,0);
        require(!personalWorkspaceView(snapshot,true,true).authorized,"network failure is not zero assignments");
        transport->stop();transport.reset();

        auto late=std::make_shared<LateChannel>();
        auto delayed=makeR05Transport({"https://gateway.invalid/r05",false,100,800},late);
        struct ReleaseLate { LateChannel& channel; ~ReleaseLate(){channel.release();} } releaseLate{*late};
        late->waitEntered();
        delayed->stop();late->release();late->waitReturned();
        const auto until=std::chrono::steady_clock::now()+std::chrono::milliseconds(100);
        do {
            const auto stopped=delayed->snapshot(Role::Employee);
            require(!stopped.connected&&stopped.workspaces.empty(),"late reply cannot reopen stopped publication");
            require(personalWorkspaceView(stopped,true,false).status==PersonalWorkspaceStatus::SignedOut,
                "late reply cannot resume a cancelled personal entry");
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        } while(std::chrono::steady_clock::now()<until);
        delayed.reset();
        std::cout<<"{\"ok\":true,\"checks\":"<<checks.load()<<",\"scope\":\"portable personal projection and actual R05 transport with controlled channel\"}\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr<<error.what()<<'\n';return 1;
    }
}
