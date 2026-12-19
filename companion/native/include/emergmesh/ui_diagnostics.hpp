// SPDX-License-Identifier: GPL-2.0-only
#pragma once
#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <locale>
#include <sstream>
#include <ostream>

namespace emergmesh::ui_diagnostics {
// App-level categories only. No input values, coordinates, identifiers or text.
enum class Counter : std::size_t {
    PaintMessage, SizeMessage, DpiMessage, FocusMessage, PointerMessage,
    KeyImeMessage, OtherMessage, RefreshTimer, InputTimer, MotionTimer,
    RefreshMessage, Shortcut, RefreshAttempt, SnapshotChanged,
    RebuildRequested, RebuildSkipped, RebuildCompleted, AnimationChanged,
    InputHandled, InvalidateRequested, PaintRenderSucceeded, PaintRenderFailed,
    PaintSkipped, HostHandled, RebuildFromInput, RebuildFromMotion,
    RebuildFromRefresh, RebuildFromWindow, RebuildFromOther, SyncFromRebuild,
    SyncFromPaint, SnapshotUnchanged, CursorMessage, AccessMessage, Count
};
enum class Phase : std::size_t {
    WindowMessage, Rebuild, Snapshot, InputPoll, Animation, Paint,
    Resize, InputSync, SceneMaterialize, Graphics, Count
};
inline constexpr std::array CounterNames{
    "message_paint", "message_size", "message_dpi", "message_focus", "message_pointer",
    "message_key_ime", "message_other", "timer_refresh", "timer_input", "timer_motion",
    "message_refresh", "shortcut", "refresh_attempt", "snapshot_changed",
    "rebuild_requested", "rebuild_skipped", "rebuild_completed", "animation_changed",
    "input_handled", "rebuild_invalidate_requested", "paint_render_succeeded", "paint_render_failed",
    "paint_skipped", "host_handled", "rebuild_from_input", "rebuild_from_motion",
    "rebuild_from_refresh", "rebuild_from_window", "rebuild_from_other", "sync_from_rebuild",
    "sync_from_paint", "snapshot_unchanged", "message_cursor", "message_accessibility"
};
inline constexpr std::array PhaseNames{
    "window_message", "rebuild", "snapshot", "input_poll", "animation", "paint",
    "resize", "paint_input_sync", "scene_materialize", "graphics"
};
static_assert(CounterNames.size()==static_cast<std::size_t>(Counter::Count));
static_assert(PhaseNames.size()==static_cast<std::size_t>(Phase::Count));
struct Timing { std::uint64_t count{}, totalUs{}, maximumUs{}; };
struct Bucket {
    std::array<std::uint64_t, CounterNames.size()> counters{};
    std::array<Timing, PhaseNames.size()> phases{};
};
static_assert(sizeof(Bucket)<=512);

class Recorder {
public:
    using Clock=std::chrono::steady_clock;
    static constexpr std::size_t MaxSeconds=300;
    bool enabled() const noexcept { return active_; }
    void start(Clock::time_point now=Clock::now()) noexcept {
        if(active_)return; // Never discard an already running measurement.
        started_=now;active_=true;
    }
    std::uint64_t elapsedMs() const noexcept {
        if(!active_)return 0;
        const auto n=std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now()-started_).count();
        return n>0?static_cast<std::uint64_t>(n):0;
    }
    void count(Counter kind) noexcept { if(active_)countAt(kind,elapsedMs()); }
    void duration(Phase phase,std::uint64_t microseconds) noexcept {
        if(active_)durationAt(phase,microseconds,elapsedMs());
    }
    // Explicit time entry points make bounded storage and clock edge cases testable.
    void countAt(Counter kind,std::uint64_t elapsedMilliseconds) noexcept {
        const auto i=static_cast<std::size_t>(kind);
        if(!active_||i>=CounterNames.size())return;
        increment(total_.counters[i],1);
        if(auto* bucket=at(elapsedMilliseconds))increment(bucket->counters[i],1);
    }
    void durationAt(Phase phase,std::uint64_t microseconds,std::uint64_t elapsedMilliseconds) noexcept {
        const auto i=static_cast<std::size_t>(phase);
        if(!active_||i>=PhaseNames.size())return;
        add(total_.phases[i],microseconds);
        if(auto* bucket=at(elapsedMilliseconds))add(bucket->phases[i],microseconds);
    }
    const Bucket& totals() const noexcept { return total_; }
    const Bucket& second(std::size_t n) const { return timeline_.at(n); }
    std::size_t secondsUsed() const noexcept { return used_; }
    std::uint64_t overflowEvents() const noexcept { return overflow_; }
    void write(std::ostream& destination) const {
        // JSON numeric formatting must not depend on the caller or global locale.
        std::ostringstream out;
        out.imbue(std::locale::classic());
        const auto elapsed=elapsedMs();
        // Include completed and partial idle seconds without installing a timer.
        const auto covered=elapsed/1000+(elapsed%1000!=0);
        const auto bounded=covered>MaxSeconds?MaxSeconds:static_cast<std::size_t>(covered);
        const auto exportedSeconds=bounded>used_?bounded:used_;
        out<<"{\"enabled\":"<<(active_?"true":"false")<<",\"timeline_limit_seconds\":"<<MaxSeconds
           <<",\"timeline_overflow_events\":"<<overflow_<<",\"elapsed_ms\":"<<elapsed
           <<",\"timing_unit\":\"elapsed_microseconds\",\"timings_overlap\":true,\"totals\":";
        writeBucket(out,total_);out<<",\"seconds\":[";
        for(std::size_t i=0;i<exportedSeconds;++i){if(i)out<<',';out<<"{\"second\":"<<i<<",\"values\":";writeBucket(out,timeline_[i]);out<<'}';}
        out<<"]}";
        const auto bytes=out.str();
        destination.write(bytes.data(),static_cast<std::streamsize>(bytes.size()));
    }
private:
    static void increment(std::uint64_t& value,std::uint64_t delta) noexcept {
        const auto room=std::numeric_limits<std::uint64_t>::max()-value;
        value+=delta>room?room:delta;
    }
    static void add(Timing& value,std::uint64_t elapsed) noexcept {
        increment(value.count,1);increment(value.totalUs,elapsed);
        if(elapsed>value.maximumUs)value.maximumUs=elapsed;
    }
    Bucket* at(std::uint64_t ms) noexcept {
        const auto second=ms/1000;
        if(second>=MaxSeconds){increment(overflow_,1);return nullptr;}
        const auto index=static_cast<std::size_t>(second);
        if(index+1>used_)used_=index+1;
        return &timeline_[index];
    }
    static void writeBucket(std::ostream& out,const Bucket& value){
        out<<"{\"counters\":{";
        for(std::size_t i=0;i<CounterNames.size();++i){if(i)out<<',';out<<'"'<<CounterNames[i]<<"\":"<<value.counters[i];}
        out<<"},\"phases\":{";
        for(std::size_t i=0;i<PhaseNames.size();++i){if(i)out<<',';const auto& t=value.phases[i];out<<'"'<<PhaseNames[i]<<"\":{\"count\":"<<t.count<<",\"sum_us\":"<<t.totalUs<<",\"max_us\":"<<t.maximumUs<<'}';}
        out<<"}}";
    }
    bool active_{};
    Clock::time_point started_{};
    std::size_t used_{};
    std::uint64_t overflow_{};
    Bucket total_{};
    std::array<Bucket,MaxSeconds> timeline_{};
};
static_assert(sizeof(Recorder)<=256*1024);

class Timer {
public:
    Timer(Recorder& recorder,Phase phase) noexcept:recorder_(recorder),phase_(phase),active_(recorder.enabled()) {
        if(active_)started_=Recorder::Clock::now();
    }
    ~Timer(){
        if(!active_)return;
        const auto elapsed=std::chrono::duration_cast<std::chrono::microseconds>(Recorder::Clock::now()-started_).count();
        recorder_.duration(phase_,elapsed>0?static_cast<std::uint64_t>(elapsed):0);
    }
    Timer(const Timer&)=delete;
    Timer& operator=(const Timer&)=delete;
private:
    Recorder& recorder_;
    Phase phase_;
    bool active_{};
    Recorder::Clock::time_point started_{};
};
}
