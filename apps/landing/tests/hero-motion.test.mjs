import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../assets/website-motion.js', import.meta.url), 'utf8');
const { initHeroFloat } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

function fixture({strength=1} = {}) {
  const target = properties => Object.assign(new EventTarget(), properties);
  let callback, clock = 0, observer;
  const layers = Array.from({length:5}, (_,index) => ({
    frames: null, canceled: false,
    getBoundingClientRect: () => ({left:100+index*20,top:100,width:100,height:100}),
    animate(frames, options) {
      assert.equal(options.composite, 'add'); this.frames=frames; this.canceled=false;
      return { pause() {}, cancel:()=>{this.canceled=true;}, effect:{setKeyframes:frames=>{this.frames=frames;}} };
    },
  }));
  const group=target({});
  const stage=target({dataset:{},hidden:false,querySelectorAll:()=>layers,
    closest:selector=>selector==='[hidden]' ? (stage.hidden ? stage : null) : group,
    getBoundingClientRect:()=>({width:stage.hidden?0:200,height:stage.hidden?0:400,top:100,bottom:500}),
  });
  const doc=target({hidden:false}), reduced=target({matches:false}), fine=target({matches:true});
  const win=target({innerHeight:900,requestAnimationFrame:fn=>{callback=fn;return 1;}, cancelAnimationFrame:()=>{callback=null;},
    IntersectionObserver:class { constructor(fn){observer=fn;} observe(){} disconnect(){} },
  });
  const destroy=initHeroFloat(stage,{win,doc,reduced,fine,strength});
  const step=(count=1)=>{for(let i=0;i<count;i++){const fn=callback;callback=null;clock+=1000/60;fn?.(clock);}};
  const visible=value=>observer([{isIntersecting:value}]);
  const pointer=type=>{const event=new Event('pointermove');Object.assign(event,{pointerType:type,clientX:120,clientY:150});stage.dispatchEvent(event);};
  const poses=()=>layers.map(layer=>layer.frames?.[0].translate);
  return {stage,group,win,doc,reduced,fine,layers,step,visible,pointer,poses,destroy,pending:()=>!!callback};
}

test('all five independently float indefinitely and pause offscreen/hidden',()=>{
  const f=fixture();f.visible(true);f.step(120);const before=f.poses();f.step(600);
  assert.ok(f.poses().every((pose,i)=>pose!==before[i]));assert.equal(new Set(f.poses()).size,5);
  f.visible(false);const paused=f.poses();f.step(60);assert.deepEqual(f.poses(),paused);assert.equal(f.pending(),false);
  f.visible(true);f.step(2);assert.equal(f.pending(),true);
  f.doc.hidden=true;f.doc.dispatchEvent(new Event('visibilitychange'));assert.equal(f.pending(),false);
  f.destroy();assert.ok(f.layers.every(layer=>layer.canceled));
});

test('pointer force is bounded, returns on leave, and touch/coarse ignore force',()=>{
  const idle=fixture(),active=fixture(),touch=fixture();
  for(const f of [idle,active,touch]){f.visible(true);f.step(120);}
  active.pointer('mouse');touch.pointer('touch');
  for(const f of [idle,active,touch])f.step(90);
  assert.deepEqual(touch.poses(),idle.poses());
  assert.ok(active.poses().every((pose,i)=>pose!==idle.poses()[i]));
  active.poses().forEach(pose=>pose.split(' ').forEach(axis=>assert.ok(Math.abs(parseFloat(axis))<=21)));
  active.stage.dispatchEvent(new Event('pointerleave'));
  for(const f of [idle,active])f.step(240);
  assert.deepEqual(active.poses(),idle.poses());
  active.fine.matches=false;active.fine.dispatchEvent(new Event('change'));active.pointer('mouse');
  for(const f of [idle,active])f.step(60);
  assert.deepEqual(active.poses(),idle.poses());
  for(const f of [idle,active,touch])f.destroy();
});

test('reduced motion removes all effects and prevents idle and pointer work',()=>{
  const f=fixture();f.visible(true);f.step(60);f.reduced.matches=true;f.reduced.dispatchEvent(new Event('change'));
  assert.equal(f.pending(),false);assert.ok(f.layers.every(layer=>layer.canceled));
  f.pointer('mouse');f.step(60);assert.equal(f.pending(),false);assert.equal(f.stage.dataset.coboFloat,'reduced');
  f.reduced.matches=false;f.reduced.dispatchEvent(new Event('change'));f.step(2);assert.equal(f.pending(),true);
  f.destroy();assert.equal(f.pending(),false);
});


test('panel switches synchronously stop hidden loops and preserve one controller per panel',()=>{
  const f=fixture({strength:.45});f.visible(true);f.step(120);
  assert.equal(initHeroFloat(f.stage,{win:f.win,doc:f.doc,reduced:f.reduced,fine:f.fine}),f.destroy);
  for(let i=0;i<12;i++) {
    f.stage.hidden=true;f.group.dispatchEvent(new Event('cobo:statechange'));
    assert.equal(f.pending(),false);const paused=f.poses();f.step(10);assert.deepEqual(f.poses(),paused);
    f.stage.hidden=false;f.group.dispatchEvent(new Event('cobo:statechange'));f.step(60);assert.equal(f.pending(),true);
  }
  f.pointer('mouse');f.step(180);
  f.poses().forEach(pose=>pose.split(' ').forEach(axis=>assert.ok(Math.abs(parseFloat(axis))<=9.45)));
  f.destroy();f.group.dispatchEvent(new Event('cobo:statechange'));f.visible(false);assert.equal(f.pending(),false);
});
