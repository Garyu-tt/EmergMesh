#pragma once
// Shared native vector painter for Companion and Connect. Geometry remains
// device independent; callers own targets, brushes, BeginDraw/EndDraw and DPI.
// SPDX-License-Identifier: GPL-2.0-only
#include <d2d1.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <vector>
#include "../generated/vectors.h"

namespace exv {
class D2dPainter final {
    ID2D1Factory* factory_{};
    ID2D1StrokeStyle* stroke_{};
    std::array<std::vector<ID2D1PathGeometry*>,EXV_COUNT> cache_;
    template<class T> static void drop(T*& p) noexcept { if(p){p->Release();p=nullptr;} }
    HRESULT prepare(exv_id id) noexcept {
        const auto* asset=ExvGet(id);
        if(!asset||!factory_)return E_INVALIDARG;
        auto& geometries=cache_[static_cast<unsigned>(id)];
        if(geometries.size()==asset->count)return S_OK;
        for(auto*& geometry:geometries)drop(geometry);
        geometries.clear();
        try { geometries.resize(asset->count,nullptr); } catch(...) {return E_OUTOFMEMORY;}
        HRESULT result=S_OK;
        for(unsigned shape_index=0;shape_index<asset->count&&SUCCEEDED(result);++shape_index){
            const auto& shape=asset->shapes[shape_index];
            result=factory_->CreatePathGeometry(&geometries[shape_index]);
            if(FAILED(result))break;
            ID2D1GeometrySink* sink=nullptr;
            result=geometries[shape_index]->Open(&sink);
            if(FAILED(result))break;
            sink->SetFillMode(D2D1_FILL_MODE_WINDING);
            bool open=false;
            for(unsigned n=0;n<shape.count&&SUCCEEDED(result);++n){
                const auto& c=shape.commands[n];
                switch(c.op){
                case EXV_OP_MOVE:
                    if(open)sink->EndFigure(D2D1_FIGURE_END_OPEN);
                    sink->BeginFigure(D2D1::Point2F(c.x1,c.y1),shape.fill==EXV_COLOR_NONE?D2D1_FIGURE_BEGIN_HOLLOW:D2D1_FIGURE_BEGIN_FILLED);
                    open=true;break;
                case EXV_OP_LINE:
                    if(!open){result=E_INVALIDARG;break;}
                    sink->AddLine(D2D1::Point2F(c.x1,c.y1));break;
                case EXV_OP_CUBIC:
                    if(!open){result=E_INVALIDARG;break;}
                    sink->AddBezier(D2D1::BezierSegment(D2D1::Point2F(c.x1,c.y1),D2D1::Point2F(c.x2,c.y2),D2D1::Point2F(c.x3,c.y3)));break;
                case EXV_OP_CLOSE:
                    if(!open){result=E_INVALIDARG;break;}
                    sink->EndFigure(D2D1_FIGURE_END_CLOSED);open=false;break;
                default:result=E_INVALIDARG;break;
                }
            }
            if(open)sink->EndFigure(D2D1_FIGURE_END_OPEN);
            const HRESULT closed=sink->Close();sink->Release();
            if(SUCCEEDED(result))result=closed;
        }
        if(FAILED(result)){for(auto*& geometry:geometries)drop(geometry);geometries.clear();}
        return result;
    }
public:
    D2dPainter()=default;
    D2dPainter(const D2dPainter&)=delete;
    D2dPainter& operator=(const D2dPainter&)=delete;
    ~D2dPainter(){Reset();}
    void Reset() noexcept {
        for(auto& list:cache_){for(auto*& geometry:list)drop(geometry);list.clear();}
        drop(stroke_);drop(factory_);
    }
    HRESULT Initialize(ID2D1Factory* factory) noexcept {
        if(factory_==factory&&stroke_)return S_OK;
        Reset();if(!factory)return E_POINTER;
        factory_=factory;factory_->AddRef();
        auto properties=D2D1::StrokeStyleProperties();
        properties.startCap=properties.endCap=properties.dashCap=D2D1_CAP_STYLE_ROUND;
        properties.lineJoin=D2D1_LINE_JOIN_ROUND;
        const HRESULT result=factory_->CreateStrokeStyle(&properties,nullptr,0,&stroke_);
        if(FAILED(result))Reset();
        return result;
    }
    HRESULT Draw(ID2D1RenderTarget* target,exv_id id,D2D1_RECT_F destination,
                 D2D1_COLOR_F current_color,ID2D1SolidColorBrush* brush) noexcept {
        if(!target||!brush)return E_POINTER;
        const auto* asset=ExvGet(id);
        const float w=destination.right-destination.left,h=destination.bottom-destination.top;
        if(!asset||!std::isfinite(w)||!std::isfinite(h)||w<=0||h<=0)return E_INVALIDARG;
        const HRESULT ready=prepare(id);if(FAILED(ready))return ready;
        const float scale=std::min(w/asset->width,h/asset->height);
        D2D1::Matrix3x2F previous;target->GetTransform(&previous);
        const auto old_color=brush->GetColor();
        const auto placement=D2D1::Matrix3x2F::Scale(scale,scale)*
            D2D1::Matrix3x2F::Translation(destination.left+(w-asset->width*scale)/2.f,destination.top+(h-asset->height*scale)/2.f);
        target->SetTransform(placement*previous);
        const auto paint=[&](uint32_t value){
            return value==EXV_COLOR_CURRENT?current_color:D2D1::ColorF(value,current_color.a);
        };
        const auto& geometries=cache_[static_cast<unsigned>(id)];
        for(unsigned n=0;n<asset->count;++n){
            const auto& shape=asset->shapes[n];
            if(shape.fill!=EXV_COLOR_NONE){brush->SetColor(paint(shape.fill));target->FillGeometry(geometries[n],brush);}
            if(shape.stroke!=EXV_COLOR_NONE&&shape.stroke_width>0){
                brush->SetColor(paint(shape.stroke));target->DrawGeometry(geometries[n],brush,shape.stroke_width,stroke_);
            }
        }
        target->SetTransform(previous);brush->SetColor(old_color);return S_OK;
    }
};
} // namespace exv
