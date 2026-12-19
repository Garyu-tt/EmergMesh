// SPDX-License-Identifier: GPL-2.0-only
#include <exoui/shell.hpp>
#include <exoui/widgets.hpp>
#include "emergmesh/context_panel.hpp"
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
 // Product intent -> shared resolver; generic geometry/motion is tested in ExoUI.
 emergmesh::ContextPanelPreferences preferences;
 bool explicitOpen=false;
 auto resolve=[&](std::size_t section,float width,bool previous=false,bool detail=false,bool fullscreen=false,float dpi=96.f){
  const auto options=emergmesh::contextPanelOptions(preferences,section,section==2?"topology":"overview",detail,fullscreen,width,explicitOpen);
  check(!options.widths.contentWidth.has_value());
  return exoui::computeAdaptiveShellLayout(width*dpi/96.f,720.f*dpi/96.f,dpi,options.widths,options.policy,previous);
 };
 const auto devices=resolve(1,1363),network=resolve(2,1363),people=resolve(3,1363),system=resolve(4,1363);
 check(devices.expanded.context.w==266.f&&network.expanded.context.w==240.f&&people.expanded.context.w==286.f&&system.expanded.context.w==266.f);
 check(resolve(1,1363,false,true).expanded.context.w==240.f);
 check(!resolve(0,1363).contextVisible&&!resolve(2,1363,false,false,true).contextVisible);
 check(!resolve(4,640).contextVisible); // Default narrow context remains explicit.
 emergmesh::requestContextPanelExpansion(preferences,explicitOpen,true);
 check(resolve(4,640).contextVisible&&!preferences.contextCollapsed&&explicitOpen);
 explicitOpen=false;
 check(resolve(2,900).automaticallyCollapsed); // Canvas capacity, not a magic width toggle.
 check(resolve(2,910,true).automaticallyCollapsed&&!resolve(2,910,false).automaticallyCollapsed);
 check(!resolve(2,930,true).automaticallyCollapsed);
 emergmesh::requestContextPanelExpansion(preferences,explicitOpen,true);
 const auto manualOpen=resolve(2,900,true);
 check(manualOpen.contextVisible&&manualOpen.expanded.contextOverlay&&!manualOpen.automaticallyCollapsed);
 explicitOpen=false;preferences.contextPinned=true;
 const auto pinned=resolve(2,900,true);
 check(pinned.contextVisible&&pinned.expanded.contextOverlay&&!pinned.automaticallyCollapsed);
 emergmesh::requestContextPanelExpansion(preferences,explicitOpen,false);
 check(!resolve(2,900).contextVisible&&preferences.contextPinned&&preferences.contextCollapsed&&!explicitOpen);
 emergmesh::requestContextPanelExpansion(preferences,explicitOpen,true);
 check(resolve(2,900).contextVisible); // The wide forced overlay can really close/reopen.
 explicitOpen=false;preferences.contextPinned=false;preferences.contextWidthAutomatic=false;preferences.contextWidth=350;
 const auto constrained=resolve(2,951);
 check(constrained.expanded.context.w==259.f&&preferences.contextWidth==350);
 check(resolve(2,1363).expanded.context.w==350.f&&resolve(1,1363,false,true).expanded.context.w==350.f);
 preferences.contextAutoCollapse=false;
 check(resolve(2,900).expanded.context.w==350.f&&!resolve(2,900).expanded.contextOverlay);
 // Route changes and temporary visibility must not rewrite durable panel intent.
 preferences={};preferences.contextWidth=341;preferences.contextWidthAutomatic=false;
 preferences.contextPinned=true;explicitOpen=false;
 for(float width:{640.f,850.f,851.f,1363.f}){
  for(const auto route:{"topology","overview","devices"}){
   const auto options=emergmesh::contextPanelOptions(preferences,2,route,false,false,width,explicitOpen);
   check(options.widths.userWidth==341.f&&options.policy.expanded&&options.policy.pinned);
   check(options.policy.minimumWorkspace==(std::string_view(route)=="devices"?420.f:600.f));
   const auto hidden=emergmesh::contextPanelOptions(preferences,2,route,false,true,width,explicitOpen);
   check(!hidden.policy.expanded&&hidden.widths.userWidth==341.f);
  }
  emergmesh::requestContextPanelExpansion(preferences,explicitOpen,false);
  check(!resolve(2,width).contextVisible&&preferences.contextPinned&&preferences.contextWidth==341);
  emergmesh::requestContextPanelExpansion(preferences,explicitOpen,true);
  check(resolve(2,width).contextVisible&&preferences.contextWidth==341);
  explicitOpen=false;
 }
 preferences={};explicitOpen=false;
 exoui::PanelMotion panel;panel.retarget(resolve(1,1363),true);
 const auto start=panel.frame();panel.retarget(resolve(2,1363));
 check(panel.frame().clip.w==start.clip.w&&panel.active());panel.tick(.05f);
 const auto intermediate=panel.frame();panel.retarget(resolve(3,1363));
 check(panel.frame().clip.w==intermediate.clip.w);panel.tick(.04f);
 const auto interrupted=panel.frame();panel.retarget(resolve(1,1363,false,true));
 check(panel.frame().clip.w==interrupted.clip.w);panel.tick(1.f);
 check(panel.frame().clip.w==240.f&&!panel.active()&&!panel.tick(.016f));
 // Regression: an overlay keeps draw/input ownership while its workspace
 // reservation catches up. The target flag changes before that motion ends.
 preferences={};preferences.contextPinned=true;explicitOpen=false;
 for(float dpi:{96.f,120.f,144.f,168.f,192.f}){
  panel.retarget(resolve(2,900,false,false,false,dpi),true);
  check(panel.frame().layout.contextOverlay);
  panel.retarget(resolve(2,1000,false,false,false,dpi));
  for(int sample=0;sample<5;++sample){
   if(sample)panel.tick(.04f);
   const auto frame=panel.frame();
   check(!exoui::intersect(frame.clip,frame.layout.workspace).empty());
   check(frame.layout.contextOverlay);
  }
  const auto docking=panel.frame();panel.retarget(resolve(2,900,false,false,false,dpi));
  check(panel.frame().clip.w==docking.clip.w&&panel.frame().layout.workspace.x==docking.layout.workspace.x);
  check(panel.frame().layout.contextOverlay);panel.tick(.05f);
  const auto returning=panel.frame();panel.retarget(resolve(2,1000,false,false,false,dpi));
  check(panel.frame().clip.w==returning.clip.w&&panel.frame().layout.workspace.x==returning.layout.workspace.x);
  check(panel.frame().layout.contextOverlay);
  panel.finish();const auto docked=panel.frame();
  check(!docked.layout.contextOverlay&&exoui::intersect(docked.clip,docked.layout.workspace).empty());
  check(!panel.active()&&!panel.tick(.016f));
  // Closing mid-dock must not release ownership before the actual overlap ends.
  panel.retarget(resolve(2,900,false,false,false,dpi),true);
  panel.retarget(resolve(2,1000,false,false,false,dpi));panel.tick(.1f);
  const auto beforeClose=panel.frame();preferences.contextCollapsed=true;
  panel.retarget(resolve(2,1000,false,false,false,dpi));
  check(panel.frame().clip.w==beforeClose.clip.w&&panel.frame().layout.workspace.x==beforeClose.layout.workspace.x);
  check(!panel.interactive()&&panel.frame().layout.contextOverlay);
  panel.tick(.04f);check(panel.frame().layout.contextOverlay);
  panel.finish();check(!panel.visible()&&!panel.frame().layout.contextOverlay);
  preferences.contextCollapsed=false;
 }
 for(float dpi:{96.f,120.f,144.f,168.f,192.f})for(float width:{640.f,820.f,900.f,951.f,1280.f}){
  preferences.contextPinned=true;panel.retarget(resolve(2,width,false,false,false,dpi),true);const auto frame=panel.frame();
  check(frame.clip.x>=0&&frame.clip.right()<=frame.layout.width+.01f);
  check(frame.layout.workspace.w>=0&&frame.layout.workspace.right()<=frame.layout.width+.01f);
  check(!panel.active()&&!panel.tick(.016f));
 }
 std::cout<<checks<<" checks, "<<failures<<" failures\n";return failures?1:0;
}
