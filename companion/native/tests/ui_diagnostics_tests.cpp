// SPDX-License-Identifier: GPL-2.0-only
#include "emergmesh/ui_diagnostics.hpp"
#include <iostream>
#include <locale>
#include <iomanip>
#include <sstream>
#include <stdexcept>
using namespace emergmesh::ui_diagnostics;
struct GroupedDigits : std::numpunct<char> {
    char do_thousands_sep() const override { return ','; }
    std::string do_grouping() const override { return "\3"; }
};
int main(){
    unsigned checks=0;
    const auto check=[&](bool ok,const char* name){++checks;if(!ok)throw std::runtime_error(name);};
    const auto index=[](auto value){return static_cast<std::size_t>(value);};
    Recorder r;
    r.count(Counter::PaintMessage);r.duration(Phase::Paint,1000);
    r.countAt(Counter::PaintMessage,999999);r.durationAt(Phase::Paint,2000,999999);
    check(r.secondsUsed()==0&&r.overflowEvents()==0,"disabled recorder performs no collection");
    check(r.totals().phases[index(Phase::Paint)].count==0,"disabled timing stays empty");
    r.start();
    r.countAt(Counter::PaintMessage,999);r.countAt(Counter::PaintMessage,1000);
    r.countAt(Counter::PaintMessage,1000);r.countAt(Counter::PointerMessage,0);
    check(r.second(0).counters[index(Counter::PaintMessage)]==1,"exclusive second boundary");
    check(r.second(1).counters[index(Counter::PaintMessage)]==2,"same-second coalescing");
    check(r.second(0).counters[index(Counter::PointerMessage)]==1,"out-of-order completion keeps original bucket");
    r.durationAt(Phase::Graphics,1500,1000);r.durationAt(Phase::Graphics,500,1999);
    auto t=r.second(1).phases[index(Phase::Graphics)];
    check(t.count==2&&t.totalUs==2000&&t.maximumUs==1500,"phase sum/max and count");
    r.start();check(r.totals().counters[index(Counter::PaintMessage)]==3,"repeated start cannot erase collection");
    r.countAt(Counter::PaintMessage,299999);
    check(r.secondsUsed()==Recorder::MaxSeconds,"last included second");
    r.countAt(Counter::PaintMessage,300000);r.durationAt(Phase::Paint,9000,500000);
    check(r.secondsUsed()==Recorder::MaxSeconds&&r.overflowEvents()==2,"timeline overflow explicit and bounded");
    check(r.totals().counters[index(Counter::PaintMessage)]==5,"overflow counters remain in totals");
    check(r.totals().phases[index(Phase::Paint)].totalUs==9000,"overflow durations remain in totals");
    check(r.second(299).counters[index(Counter::PaintMessage)]==1,"overflow does not wrap and destroy earlier evidence");
    const auto used=r.secondsUsed();r.countAt(Counter::Count,1);r.durationAt(Phase::Count,2,1);
    check(r.secondsUsed()==used&&r.overflowEvents()==2,"invalid enum does not index storage");
    r.durationAt(Phase::Resize,std::numeric_limits<std::uint64_t>::max(),0);r.durationAt(Phase::Resize,5,0);
    check(r.totals().phases[index(Phase::Resize)].totalUs==std::numeric_limits<std::uint64_t>::max(),"duration saturation avoids rollover");
    std::ostringstream json;r.write(json);const auto data=json.str();
    check(data.find("\"timeline_overflow_events\":2")!=std::string::npos,"overflow is exported");
    check(data.find("\"timings_overlap\":true")!=std::string::npos,"nested timer boundary disclosed");
    check(data.size()<2*1024*1024,"worst bucket count serializes within fixed output limit");
    check(sizeof(Recorder)<=256*1024&&sizeof(Bucket)<=512,"storage budget");
    Recorder formatted;
    formatted.start();
    formatted.durationAt(Phase::Paint,123456,0);
    std::ostringstream localized;
    localized.imbue(std::locale(std::locale::classic(),new GroupedDigits));
    localized<<std::hex<<std::showpos<<std::showbase;
    const auto flags=localized.flags();
    const auto locale=localized.getloc();
    formatted.write(localized);
    check(localized.str().find("\"sum_us\":123456")!=std::string::npos,"JSON uses ungrouped decimal regardless of caller format");
    check(localized.str().find("\"timeline_limit_seconds\":300")!=std::string::npos,"JSON timeline limit is decimal");
    check(localized.flags()==flags&&localized.getloc()==locale,"serialization preserves caller formatting");
    std::cout<<checks<<" diagnostics checks PASS; state="<<sizeof(Recorder)<<" bytes; output="<<data.size()<<" bytes\n";
}
