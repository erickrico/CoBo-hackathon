import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Load the exact browser module without changing the package's module type.
const source = readFileSync(new URL('../assets/website-motion.js', import.meta.url), 'utf8');
const { createSelectionController, nextTabIndex, shaderMode, easeSpeed, footerShaderTarget, footerShaderMode, FOOTER_SHADER } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };

test('three selectors commit independently with the correct full-panel key', async () => {
  const events=[];
  const make=(group,values)=>createSelectionController({values,initial:values[0],prepare:async()=>{},commit:(value,previous)=>events.push({group,value,previous})});
  const charge=make('charge',['quick','products']);
  const provider=make('provider',['shopify','woocommerce']);
  const sales=make('sales',['charts','breakdown']);
  await charge.select('products'); await sales.select('breakdown');
  assert.equal(provider.value,'shopify');
  await provider.select('woocommerce');
  assert.deepEqual(events,[{group:'charge',value:'products',previous:'quick'},{group:'sales',value:'breakdown',previous:'charts'},{group:'provider',value:'woocommerce',previous:'shopify'}]);
  assert.equal(await provider.select('invalid'),false);
  assert.equal(await provider.select('woocommerce'),false);
  assert.equal(events.length,3);
});

test('real provider markup starts on Shopify with matching selected tab and visible panel', () => {
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  assert.match(html, /data-cobo-tabs="provider"\s+data-cobo-active="shopify"/);
  const tab=html.match(/<button\b[^>]*id="provider-shopify-tab"[^>]*>/)?.[0];
  assert.ok(tab);assert.match(tab,/aria-selected="true"/);assert.match(tab,/tabindex="0"/);
  const panel=html.match(/<div\b[^>]*id="provider-shopify-panel"[^>]*>/)?.[0];
  assert.ok(panel);assert.doesNotMatch(panel,/\bhidden\b|\binert\b/);
});

test('a late image cannot override a newer selection', async () => {
  const b=deferred(),c=deferred(),events=[];
  const controller=createSelectionController({values:['a','b','c'],initial:'a',prepare:value=>({b,c}[value].promise),commit:value=>events.push(value)});
  const first=controller.select('b'),last=controller.select('c');
  c.resolve(); assert.equal(await last,true);
  b.resolve(); assert.equal(await first,false);
  assert.deepEqual(events,['c']); assert.equal(controller.value,'c');
});

test('selecting the current state cancels pending alternate image work', async () => {
  const image=deferred(),events=[];
  const controller=createSelectionController({values:['quick','products'],initial:'quick',prepare:()=>image.promise,commit:value=>events.push(value)});
  const pending=controller.select('products');
  await controller.select('quick'); image.resolve();
  assert.equal(await pending,false); assert.equal(controller.value,'quick'); assert.deepEqual(events,[]);
});

test('decode failure retains valid content and permits an explicit retry', async () => {
  let fail=true; const errors=[],events=[];
  const controller=createSelectionController({values:['charts','breakdown'],initial:'charts',prepare:async()=>{if(fail)throw Error('offline');},commit:value=>events.push(value),error:value=>errors.push(value)});
  assert.equal(await controller.select('breakdown'),false); assert.equal(controller.value,'charts');
  fail=false; assert.equal(await controller.select('breakdown'),true);
  assert.deepEqual(errors,['breakdown']); assert.deepEqual(events,['breakdown']);
});

test('stale failure and disposed async work do not affect the visible state', async () => {
  const image=deferred(),errors=[],events=[];
  const controller=createSelectionController({values:['a','b'],initial:'a',prepare:()=>image.promise,commit:value=>events.push(value),error:value=>errors.push(value)});
  const pending=controller.select('b'); controller.destroy(); image.reject(Error('gone'));
  assert.equal(await pending,false); assert.equal(await controller.select('b'),false);
  assert.deepEqual(errors,[]); assert.deepEqual(events,[]);
});

test('a superseded decode failure does not display an obsolete error', async () => {
  const first=deferred(),errors=[],events=[];
  const controller=createSelectionController({values:['a','b','c'],initial:'a',prepare:value=>value==='b'?first.promise:Promise.resolve(),commit:value=>events.push(value),error:value=>errors.push(value)});
  const pending=controller.select('b'); await controller.select('c');first.reject(Error('stale'));
  await pending;assert.deepEqual(errors,[]);assert.deepEqual(events,['c']);
});

test('keyboard arrows wrap while Home/End choose boundaries', () => {
  assert.equal(nextTabIndex('ArrowLeft',0,2),1);
  assert.equal(nextTabIndex('ArrowRight',1,2),0);
  assert.equal(nextTabIndex('Home',1,2),0);
  assert.equal(nextTabIndex('End',0,2),1);
  assert.equal(nextTabIndex('Tab',0,2),null);
  assert.equal(nextTabIndex('Enter',0,2),null); // Browser's native button click.
});

test('shader lifecycle forbids hidden, offscreen, reduced, coarse and endless loops', () => {
  const active={reduced:false,fine:true,hidden:false,visible:true,lost:false,elapsed:0};
  assert.equal(shaderMode(active),'running');
  assert.equal(shaderMode({...active,hidden:true}),'paused');
  assert.equal(shaderMode({...active,visible:false}),'paused');
  assert.equal(shaderMode({...active,reduced:true}),'reduced');
  assert.equal(shaderMode({...active,fine:false}),'reduced');
  assert.equal(shaderMode({...active,elapsed:6}),'settled');
  assert.equal(shaderMode({...active,lost:true}),'fallback');
});

test('footer shader speed eases without jumps or overshoot, independent of frame rate', () => {
  const {base,boost}=FOOTER_SHADER;
  let fast=base,slow=base;
  for(let i=0;i<60;i++) fast=easeSpeed(fast,boost,1/60);
  for(let i=0;i<15;i++) slow=easeSpeed(slow,boost,1/15);
  assert.ok(Math.abs(fast-slow)<.02,`${fast} vs ${slow}`);
  let speed=base,previous=base;
  for(let i=0;i<180;i++) {
    speed=easeSpeed(speed,boost,1/60);
    assert.ok(speed>=previous && speed<=boost);
    assert.ok(speed-previous<.2,'no visible jump in one frame');
    previous=speed;
  }
  assert.equal(speed,boost);
  for(let i=0;i<300;i++) speed=easeSpeed(speed,base,1/60);
  assert.equal(speed,base);
  assert.equal(easeSpeed(2,3,NaN),2);assert.equal(easeSpeed(2,3,-1),2);assert.equal(easeSpeed(2,NaN,.1),2);
});

test('footer shader boosts only while engaged, returns to baseline on exit, then settles', () => {
  assert.equal(footerShaderTarget({engaged:true,idle:99}),FOOTER_SHADER.boost);
  assert.equal(footerShaderTarget({engaged:false,idle:0}),FOOTER_SHADER.base);
  assert.equal(footerShaderTarget({engaged:false,idle:FOOTER_SHADER.idle}),0);
  assert.ok(FOOTER_SHADER.boost>FOOTER_SHADER.base*2 && FOOTER_SHADER.boost<=5);
  const on={reduced:false,hidden:false,visible:true,lost:false,engaged:false,idle:0,speed:1};
  assert.equal(footerShaderMode(on),'running');
  assert.equal(footerShaderMode({...on,engaged:true}),'boosted');
  assert.equal(footerShaderMode({...on,speed:2.5}),'running');
  assert.equal(footerShaderMode({...on,idle:FOOTER_SHADER.idle,speed:0}),'settled');
  assert.equal(footerShaderMode({...on,idle:FOOTER_SHADER.idle,speed:.4}),'running');
  assert.equal(footerShaderMode({...on,visible:false,engaged:true}),'paused');
  assert.equal(footerShaderMode({...on,hidden:true}),'paused');
  assert.equal(footerShaderMode({...on,reduced:true,engaged:true}),'reduced');
  assert.equal(footerShaderMode({...on,lost:true}),'fallback');
});

test('footer motion keeps no orbit, echo, glyph or print/scent interaction', () => {
  const css=readFileSync(new URL('../assets/website-motion.css',import.meta.url),'utf8');
  for(const legacy of [/data-cobo-orbit/,/cobo-footer-echo/,/data-cobo-glyph/,/--cobo-orbit-turn/,/--cobo-scent/,/data-cobo-scent/,/data-cobo-print/,/footerPose/]) {
    assert.doesNotMatch(source,legacy);assert.doesNotMatch(css,legacy);
  }
  assert.match(css,/\[data-cobo-footer-shader\] \{ pointer-events:none/);
  // The hero keeps its own controller; the footer canvas never shares its timeline.
  assert.match(source,/matches\('\[data-cobo-footer-shader\]'\)\s*\? initFooterShader/);
});

test('footer markup is the CTA card with a confined decorative shader', () => {
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  const footer=html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0];
  assert.ok(footer);
  const card=footer.match(/<(\w+)\b[^>]*data-cobo-footer\b[^>]*>/)?.[0];
  assert.ok(card);assert.match(card,/footer-cta-card/);assert.match(card,/data-cobo-reveal="footer"/);
  const canvas=footer.match(/<canvas\b[^>]*>/g)||[];
  assert.equal(canvas.length,1);
  assert.match(canvas[0],/data-cobo-shader/);assert.match(canvas[0],/data-cobo-footer-shader/);assert.match(canvas[0],/aria-hidden="true"/);
  const inside=footer.slice(footer.indexOf(card));
  assert.ok(inside.indexOf(canvas[0])>=0,'shader is inside the card');
  const title=footer.match(/<h2\b[^>]*id="footer-cta-title"[^>]*>([\s\S]*?)<\/h2>/);
  assert.ok(title);assert.equal(title[1].replace(/<[^>]+>/g,'').replace(/\s+/g,' ').trim(),'Cobra bonito hoy');
  const cta=footer.match(/<(a|button)\b[^>]*data-cobo-download[^>]*>([\s\S]*?)<\/\1>/);
  assert.ok(cta);assert.equal(cta[2].replace(/<[^>]+>/g,'').replace(/\s+/g,' ').trim(),'Descargar CoBo');
  assert.doesNotMatch(footer,/data-cobo-scent|data-cobo-wordmark|huele/);
});
