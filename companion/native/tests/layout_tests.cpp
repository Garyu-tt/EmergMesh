// SPDX-License-Identifier: GPL-2.0-only
#include <exoui/shell.hpp>
#include <exoui/widgets.hpp>
#include <cmath>
#include <iostream>
int main(){
 int failures=0,checks=0;
 auto check=[&](bool ok){++checks;if(!ok)++failures;};
 for(float dpi:{96.f,120.f,144.f,192.f})for(float width:{640.f,820.f,1024.f,1280.f,1363.f,1920.f}){
  const auto l=exoui::computeShellLayout(width*dpi/96,720*dpi/96,dpi,266,true);
  check(std::abs(l.width-width)<.01f);check(l.navigation.size()==5);
  for(const auto& r:l.navigation){check(r.x==0);check(std::abs(r.h-l.navigation[0].h)<.01f);check(r.y>=l.top.bottom());check(r.bottom()<=l.status.y+.01f);}
  check(l.workspace.w>0);check(l.zephyr.right()<=l.width+.01f);check(l.zephyr.y==l.top.bottom());
  check(l.contextOverlay==(width<=850));check(l.status.bottom()<=l.height+.01f);
 }
 const auto desktop=exoui::computeShellLayout(1363,936,96,266,true);
 check(desktop.rail.w==112);check(desktop.context.w==266);check(desktop.zephyr.w==417);
 const auto dark=exoui::theme(exoui::Appearance::Obsidian),light=exoui::theme(exoui::Appearance::Daylight);
 check(dark.base.r<.1f&&light.base.r>.9f);
 std::cout<<checks<<" checks, "<<failures<<" failures\n";return failures?1:0;
}
