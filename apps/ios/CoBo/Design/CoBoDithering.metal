// Native specialization of Paper Shaders 0.0.82 Dithering (simplex / 4x4).
// Copyright 2026 Paper. Apache-2.0; see Resources/Licenses/PaperShaders-*.
// Modified for SwiftUI stitchable shaders: point coordinates, transparent output,
// vertical fade, fixed reference settings and a single 180-degree canvas rotation.
#include <metal_stdlib>
using namespace metal;

static float3 paperMod289(float3 x) { return x - floor(x / 289.0) * 289.0; }
static float3 paperPermute(float3 x) { return paperMod289(((x * 34.0) + 1.0) * x); }
static float paperSimplex(float2 v) {
    const float4 C(0.211324865405187, 0.366025403784439,
                   -0.577350269189626, 0.024390243902439);
    float2 i = floor(v + dot(v, C.yy));
    float2 x0 = v - i + dot(i, C.xx);
    float2 i1 = x0.x > x0.y ? float2(1, 0) : float2(0, 1);
    float4 x12 = x0.xyxy + C.xxzz;
    x12.xy -= i1;
    i = i - floor(i / 289.0) * 289.0;
    float3 p = paperPermute(paperPermute(i.y + float3(0, i1.y, 1))
                           + i.x + float3(0, i1.x, 1));
    float3 m = max(0.5 - float3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
    m *= m;
    m *= m;
    float3 x = 2.0 * fract(p * C.www) - 1.0;
    float3 h = abs(x) - 0.5;
    float3 a0 = x - floor(x + 0.5);
    m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
    float3 g;
    g.x = a0.x * x0.x + h.x * x0.y;
    g.yz = a0.yz * x12.xz + h.yz * x12.yw;
    return 130.0 * dot(m, g);
}

[[ stitchable ]] half4 coboDithering(float2 position, half4 source, float2 size,
                                    float seconds, float intensity, float fadeStart,
                                    float fadeEnd, float2 tilt) {
    // SwiftUI uses top-left points; WebGL uses bottom-left pixels. Convert then
    // rotate the whole canvas 180 degrees exactly once (Paper EII-0).
    float2 point(size.x - position.x, position.y);
    float2 grid = (point - 0.5 * size) / 2.0; // size=2 CSS px, independent of DPR
    float2 snapped = (floor(grid) + 0.5) * 2.0;
    float2 uv = ((snapped + tilt) / 0.38 + 0.5) * 0.001;
    float t = 0.5 * seconds * 0.95;
    float noise = 0.5 * paperSimplex(uv - float2(0, 0.3 * t))
                + 0.5 * paperSimplex(2.0 * uv + float2(0, 0.32 * t));
    float shape = smoothstep(0.3, 0.9, 0.5 + 0.5 * noise);
    constexpr int bayer[16] = {0,8,2,10, 12,4,14,6, 3,11,1,9, 15,7,13,5};
    int2 cell = int2(floor(fract(grid / 4.0) * 4.0));
    float threshold = float(bayer[cell.y * 4 + cell.x]) / 16.0 - 0.5;
    float dots = step(0.5, shape + threshold);
    float y = position.y / max(size.y, 1.0);
    float fade = fadeEnd <= fadeStart ? 1.0 : 1.0 - clamp((y - fadeStart) / (fadeEnd - fadeStart), 0.0, 1.0);
    half alpha = half(fade * clamp(intensity, 0.0, 1.0)) * source.a;
    half3 color = mix(source.rgb, half3(0.0, 178.0 / 255.0, 1.0), half(dots));
    return half4(color * alpha, alpha);
}
