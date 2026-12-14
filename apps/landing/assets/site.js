/* CoBo native Metal → GLSL specialization of Paper Shaders 0.0.82 Dithering.
 * Copyright 2026 Paper. Apache-2.0; see assets/licenses/PaperShaders-*.
 * Same simplex octaves, Bayer 4×4, 2 CSS px cells, .38 scale, .95 speed,
 * cyan, single 180° rotation and whole-backfill welcome fade as iOS.
 */
(() => {
  const select = document.getElementById('theme');
  select.value = coboTheme.choice;
  coboTheme.apply(select.value);
  select.addEventListener('change', () => {
    coboTheme.apply(select.value);
    try { localStorage.setItem('cobo-theme', select.value); } catch {}
  });

  const canvas = document.getElementById('dither');
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: false, powerPreference: 'low-power' });
  if (!gl) { canvas.dataset.renderer = 'fallback'; return; }
  const vertex = `#version 300 es
    in vec2 position;
    void main(){gl_Position=vec4(position,0.,1.);}`;
  const fragment = `#version 300 es
    precision highp float;
    uniform vec2 size;
    uniform float dpr, seconds, dark;
    uniform vec2 pointer;
    uniform float influence;
    out vec4 outColor;
    vec3 mod289(vec3 x){return x-floor(x/289.)*289.;}
    vec3 permute(vec3 x){return mod289(((x*34.)+1.)*x);}
    float simplex(vec2 v){
      const vec4 C=vec4(.211324865405187,.366025403784439,-.577350269189626,.024390243902439);
      vec2 i=floor(v+dot(v,C.yy));
      vec2 x0=v-i+dot(i,C.xx);
      vec2 i1=x0.x>x0.y?vec2(1,0):vec2(0,1);
      vec4 x12=x0.xyxy+C.xxzz; x12.xy-=i1;
      i=i-floor(i/289.)*289.;
      vec3 p=permute(permute(i.y+vec3(0,i1.y,1))+i.x+vec3(0,i1.x,1));
      vec3 m=max(.5-vec3(dot(x0,x0),dot(x12.xy,x12.xy),dot(x12.zw,x12.zw)),0.);
      m*=m;m*=m;
      vec3 x=2.*fract(p*C.www)-1.;
      vec3 h=abs(x)-.5;
      vec3 a0=x-floor(x+.5);
      m*=1.79284291400159-.85373472095314*(a0*a0+h*h);
      vec3 g;g.x=a0.x*x0.x+h.x*x0.y;g.yz=a0.yz*x12.xz+h.yz*x12.yw;
      return 130.*dot(m,g);
    }
    void main(){
      vec2 position=vec2(gl_FragCoord.x/dpr,size.y-gl_FragCoord.y/dpr);
      vec2 point=vec2(size.x-position.x,position.y);
      vec2 grid=(point-.5*size)/2.;
      vec2 snapped=(floor(grid)+.5)*2.;
      vec2 uv=(snapped/.38+.5)*.001;
      float t=.5*seconds*.95;
      float noise=.5*simplex(uv-vec2(0,.3*t))+.5*simplex(2.*uv+vec2(0,.32*t));
      float shape=smoothstep(.3,.9,.5+.5*noise);
      // Change the local shape, never the snapped dot grid or the welcome fade.
      float lens=1.-smoothstep(0.,160.,distance(position,pointer));
      shape=clamp(shape+.35*lens*influence,0.,1.);
      const int bayer[16]=int[16](0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5);
      ivec2 cell=ivec2(floor(fract(grid/4.)*4.));
      float threshold=float(bayer[cell.y*4+cell.x])/16.-.5;
      float dots=step(.5,shape+threshold);
      float fade=1.-clamp((position.y/size.y-65./482.)/((65.+422.*.7956)/482.-65./482.),0.,1.);
      vec3 color=mix(vec3(1.-dark),vec3(0,178./255.,1),dots);
      outColor=vec4(color*fade,fade);
    }`;
  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source); gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader); throw new Error('Shader unavailable');
    }
    return shader;
  }
  let program;
  try {
    program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Shader unavailable');
  } catch { canvas.dataset.renderer = 'fallback'; return; }
  gl.useProgram(program);
  const buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'position');
  gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position,2,gl.FLOAT,false,0,0);
  const uniforms = Object.fromEntries(['size','dpr','seconds','dark','pointer','influence'].map(key => [key,gl.getUniformLocation(program,key)]));
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
  const pointer = {x:-1000,y:-1000,strength:0,target:0};
  const hero = document.querySelector('.hero');
  hero.addEventListener('pointermove',event=>{
    if(!finePointer.matches||motion.matches||event.pointerType==='touch')return;
    const rect=canvas.getBoundingClientRect();
    pointer.x=event.clientX-rect.left;pointer.y=event.clientY-rect.top;
    pointer.target=pointer.y>=0&&pointer.y<=rect.height?1:0;
  });
  hero.addEventListener('pointerleave',()=>{pointer.target=0;});
  finePointer.addEventListener('change',()=>{pointer.target=0;pointer.strength=0;draw();});
  let elapsed = 0, previous = null, frame = 0, visible = true, lost = false;
  function draw() {
    if (lost) return;
    const {width,height} = canvas.getBoundingClientRect();
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = Math.round(width*dpr), h = Math.round(height*dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width=w; canvas.height=h; gl.viewport(0,0,w,h); }
    gl.uniform2f(uniforms.size,width,height); gl.uniform1f(uniforms.dpr,dpr);
    gl.uniform1f(uniforms.seconds,motion.matches ? 0 : elapsed);
    gl.uniform1f(uniforms.dark,document.documentElement.dataset.theme === 'dark' ? 1 : 0);
    gl.uniform2f(uniforms.pointer,pointer.x,pointer.y);
    gl.uniform1f(uniforms.influence,motion.matches||!finePointer.matches?0:pointer.strength);
    canvas.dataset.hover=pointer.strength.toFixed(3);
    gl.drawArrays(gl.TRIANGLES,0,6);
    canvas.dataset.renderer='webgl2';
  }
  function tick(now) {
    if (previous === null) previous = now;
    if (now - previous >= 1000/30) {
      const delta=(now-previous)/1000;
      elapsed+=delta;
      // A 300ms linear release avoids an abrupt edge when leaving the field.
      const amount=delta/.3;
      pointer.strength+=Math.max(-amount,Math.min(amount,pointer.target-pointer.strength));
      previous=now;draw();
    }
    frame=requestAnimationFrame(tick);
  }
  function sync() {
    cancelAnimationFrame(frame); previous=null;
    const running=!motion.matches && !document.hidden && visible && !lost;
    if(!running){pointer.target=0;pointer.strength=0;}
    canvas.dataset.motion=running ? 'running' : 'paused';
    draw(); if(running) frame=requestAnimationFrame(tick);
  }
  new ResizeObserver(draw).observe(canvas);
  new IntersectionObserver(([entry]) => { visible=entry.isIntersecting; sync(); }).observe(canvas);
  motion.addEventListener('change',sync);
  document.addEventListener('visibilitychange',sync);
  window.addEventListener('cobo-theme',draw);
  canvas.addEventListener('webglcontextlost',event => { event.preventDefault(); lost=true; sync(); canvas.dataset.renderer='fallback'; });
  // A restored context needs rebuilt GPU resources; a reload restores animation.
  sync();
})();
