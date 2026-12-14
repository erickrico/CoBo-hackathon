// Local browser harness: import and call runWebsiteChecks() on the static preview.
// No package dependency, backend request, or production hook is required.
export async function runWebsiteChecks() {
  const root=document.querySelector('[data-cobo-website]');
  const results=[];
  const check=(name,pass,details)=>{results.push({name,pass:Boolean(pass),details});};
  const pageImages=[...root.querySelectorAll('img')];
  const decoded=await Promise.allSettled(pageImages.map(async image=>{image.loading='eager';await image.decode();if(!image.naturalWidth)throw Error('Empty image');}));
  check('all page images decode, including hero and photographic cards',decoded.every(item=>item.status==='fulfilled'),
    decoded.flatMap((item,index)=>item.status==='rejected'?[pageImages[index].getAttribute('src')]:[]));
  async function select(group,value) {
    if(group.dataset.coboActive===value)return;
    await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>{group.removeEventListener('cobo:statechange',onchange);reject(Error(`Selection timeout: ${value}`));},4000);
      const onchange=event=>{if(event.detail.value===value){clearTimeout(timeout);group.removeEventListener('cobo:statechange',onchange);resolve();}};
      group.addEventListener('cobo:statechange',onchange);
      group.querySelector(`[data-cobo-tab="${value}"]`).click();
    });
  }
  const groups=[...root.querySelectorAll('[data-cobo-tabs]')];
  check('module initialized',root.dataset.coboMotion==='ready');
  check('two independent groups',groups.length===2);
  check('Shopify is the initial provider',root.querySelector('[data-cobo-tabs="provider"]')?.dataset.coboActive==='shopify');
  for(const group of groups) {
    group.scrollIntoView({behavior:'instant',block:'center'});
    await Promise.all([...group.querySelectorAll('[data-cobo-panel]:not([hidden]) img')].map(async image=>{image.loading='eager';await image.decode();}));
    const initial=group.dataset.coboActive;
    const before=group.querySelector('[data-cobo-stage]').getBoundingClientRect().height;
    const others=groups.filter(g=>g!==group).map(g=>g.dataset.coboActive);
    for(const tab of group.querySelectorAll('[data-cobo-tab]')) {
      await select(group,tab.dataset.coboTab);
      const active=[...group.querySelectorAll('[data-cobo-panel]')].filter(p=>!p.hidden);
      check(`${group.dataset.coboTabs}/${tab.dataset.coboTab}: panel, selection and captures`,active.length===1 && active[0].dataset.coboPanel===tab.dataset.coboTab && !active[0].inert && tab.getAttribute('aria-selected')==='true' && [...active[0].querySelectorAll('img')].every(img=>img.complete && img.naturalWidth>0));
      check(`${group.dataset.coboTabs}/${tab.dataset.coboTab}: capture ancestry stays opaque`,[...active[0].querySelectorAll('[data-cobo-screen]')].every(screen=>{
        for(let node=screen;node && node!==root;node=node.parentElement) {
          if(Number(getComputedStyle(node).opacity)<1 || node.getAnimations().some(animation=>animation.effect.getKeyframes().some(frame=>'opacity' in frame && Number(frame.opacity)<1)))return false;
        }
        return true;
      }));
      if(group.dataset.coboTabs==='provider') {
        const paths=[...active[0].querySelectorAll('img')].map(image=>new URL(image.src).pathname);
        check(`provider/${tab.dataset.coboTab}: matching native import and catalog pair`,['import','catalog'].every(phase=>paths.some(path=>path.endsWith(`/provider-${tab.dataset.coboTab}-${phase}.webp`))));
      }
      const after=group.querySelector('[data-cobo-stage]').getBoundingClientRect().height;
      check(`${group.dataset.coboTabs}/${tab.dataset.coboTab}: stable stage`,Math.abs(after-before)<1,{before,after});
    }
    check(`${group.dataset.coboTabs}: independent`,JSON.stringify(others)===JSON.stringify(groups.filter(g=>g!==group).map(g=>g.dataset.coboActive)));
    await select(group,initial);
    const tabs=[...group.querySelectorAll('[data-cobo-tab]')];
    tabs[0].focus();tabs[0].dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}));
    check(`${group.dataset.coboTabs}: End focuses last tab`,document.activeElement===tabs.at(-1));
    // Returning to the current state invalidates any in-flight keyboard request.
    tabs.find(tab=>tab.dataset.coboTab===initial).click();
  }
  const faq=root.querySelector('details[data-cobo-faq]');
  const open=faq.open;faq.querySelector('summary').click();
  check('FAQ toggles natively',faq.open!==open);faq.querySelector('summary').click();
  check('FAQ returns to original state',faq.open===open);
  const originalURL=location.href;
  history.replaceState(null,'','#comisiones-codi');
  dispatchEvent(new HashChangeEvent('hashchange'));
  check('FAQ fragment opens the matching answer',faq.open);
  faq.open=false;
  dispatchEvent(new HashChangeEvent('hashchange'));
  check('repeated current-fragment navigation reopens answer',faq.open);
  faq.open=open;history.replaceState(null,'',originalURL);
  const provider=groups.find(group=>group.dataset.coboTabs==='provider');
  provider.scrollIntoView({behavior:'instant',block:'center'});
  await select(provider,'woocommerce');
  const screens=[...provider.querySelectorAll('[data-cobo-panel]:not([hidden]) [data-cobo-screen]')];
  const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
  check('capture presentation respects motion preference',screens.every(screen=>reduced ? screen.getAnimations().length===0 : screen.getAnimations().length>0));
  check('native capture pixels have no opacity or filter animation',screens.every(screen=>screen.getAnimations().every(animation=>animation.effect.getKeyframes().every(frame=>!('opacity' in frame) && !('filter' in frame)))));
  await new Promise(resolve=>setTimeout(resolve,1250));
  check('capture presentation settles without an endless loop',screens.every(screen=>screen.getAnimations().length===0));
  await select(provider,'shopify');
  root.querySelector('[data-cobo-footer]').scrollIntoView({behavior:'instant',block:'center'});
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(resolve,50))));
  check('offscreen capture sequences cancel', [...provider.querySelectorAll('[data-cobo-screen]')].every(screen=>screen.getAnimations().length===0));
  check('no horizontal overflow',document.documentElement.scrollWidth<=innerWidth,{viewport:innerWidth,width:document.documentElement.scrollWidth});
  check('legacy controllers absent',![...document.scripts].some(script=>/\/(site|scenes|theme)\.js/.test(script.src)));
  const resourceURLs=performance.getEntriesByType('resource').map(entry=>new URL(entry.name,location.href).pathname);
  check('no payment or account traffic',!resourceURLs.some(path=>/^\/(api|auth|p)\//.test(path)));
  return {width:innerWidth,reduced:matchMedia('(prefers-reduced-motion: reduce)').matches,results,passed:results.every(result=>result.pass)};
}

// Native desktop webviews may report a host viewport rather than requested emulation.
// Same-origin frames give exact CSS viewport sizes without mutating source HTML.
export async function runResponsiveChecks(widths=[320,390,768,1440], footerOnly=false) {
  const reports=[];
  for (const width of widths) {
    const frame=document.createElement('iframe');
    frame.title=`Temporary CoBo QA viewport ${width}`;
    Object.assign(frame.style,{position:'fixed',top:'0',left:'0',width:`${width}px`,height:'900px',border:'0',zIndex:'9999'});
    frame.src='/';
    await new Promise((resolve,reject)=>{frame.onload=resolve;frame.onerror=reject;document.body.append(frame);});
    try {
      await Promise.all([...frame.contentDocument.querySelectorAll('link[rel="stylesheet"]')].map(link=>new Promise(resolve=>{link.onload=resolve;link.href=`${new URL(link.href).pathname}?qa=${Date.now()}`;})));
      await frame.contentDocument.fonts.ready;
      // Static preview webviews may retain a cached entry module across reloads.
      await frame.contentWindow.eval(`import('/assets/website-motion.js').then(m=>m.initWebsite(document.querySelector('[data-cobo-website]'))()).then(()=>import('/assets/website-motion.js?qa=${Date.now()}'))`);
      const run=footerOnly ? 'm.runFooterChecks()' : '({...(await m.runWebsiteChecks()),footer:await m.runFooterChecks()})';
      reports.push(await frame.contentWindow.eval(`import("/tests/website-browser-check.mjs?responsive=presentation4").then(async m=>${run})`));
    } finally {frame.remove();}
  }
  return reports;
}

// Footer CTA card: confinement, input passthrough and a measurable shader speed-up/return.
// Never activates the download CTA: its destination is still pending.
export async function runFooterChecks() {
  const card=document.querySelector('[data-cobo-footer]');
  if(!card)return {passed:false,reason:'Footer card missing'};
  const canvas=card.querySelector('[data-cobo-footer-shader]'),title=card.querySelector('#footer-cta-title'),cta=card.querySelector('[data-cobo-download]');
  const hero=document.querySelector('[data-cobo-shader]:not([data-cobo-footer-shader])');
  card.scrollIntoView({behavior:'instant',block:'center'});
  await new Promise(resolve=>setTimeout(resolve,700));
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const text=node=>node?.textContent.replace(/\s+/g,' ').trim();
  const inside=(inner,outer)=>inner.left>=outer.left-1 && inner.right<=outer.right+1 && inner.top>=outer.top-1 && inner.bottom<=outer.bottom+1;
  // Timeline rate in shader-seconds per wall second, from the published shader clock.
  const rate=async(ms=600)=>{const t0=+canvas.dataset.time,n0=performance.now();await wait(ms);return (+canvas.dataset.time-t0)/((performance.now()-n0)/1000);};
  const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches,webgl=canvas?.dataset.renderer==='webgl2';
  const box=card.getBoundingClientRect(),ctaBox=cta?.getBoundingClientRect();
  const heroMotion=hero?.dataset.motion;
  const checks={
    cardHooks:card.matches('.footer-cta-card') && !!canvas && canvas.getAttribute('aria-hidden')==='true',
    headline:text(title)==='Cobra bonito hoy' && card.getAttribute('aria-labelledby')!==null,
    cta:!!cta && text(cta)==='Descargar CoBo',
    contentInsideCard:inside(title.getBoundingClientRect(),box) && inside(ctaBox,box),
    shaderConfined:inside(canvas.getBoundingClientRect(),box) && ['hidden','clip'].includes(getComputedStyle(card).overflow.split(' ')[0]),
    shaderIgnoresInput:getComputedStyle(canvas).pointerEvents==='none' && document.elementFromPoint(ctaBox.left+ctaBox.width/2,ctaBox.top+ctaBox.height/2)?.closest('[data-cobo-download]')===cta,
    rendererOrFallback:webgl || canvas.dataset.renderer==='fallback',
    noScentLeftovers:!card.querySelector('[data-cobo-scent],[data-cobo-wordmark],[data-cobo-orbit]'),
    noOverflow:document.documentElement.scrollWidth<=innerWidth,
  };
  const timing={};
  if(!webgl) {
    checks.fallbackStatic=canvas.dataset.motion==='fallback';
  } else if(reduced) {
    const t0=canvas.dataset.time;
    card.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
    await wait(600);
    checks.reducedStatic=canvas.dataset.motion==='reduced' && canvas.dataset.time===t0 && card.dataset.coboShaderBoost==='false';
    card.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse'}));
  } else {
    timing.baseline=await rate();
    const before=+canvas.dataset.time;
    card.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
    await wait(900);
    timing.hover=await rate();
    checks.boostEngaged=card.dataset.coboShaderBoost==='true' && canvas.dataset.motion==='boosted';
    checks.accelerates=timing.baseline>.6 && timing.baseline<1.4 && timing.hover>timing.baseline*2;
    checks.timelineContinuous=+canvas.dataset.time>before;
    card.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse'}));
    await wait(2300);
    timing.exit=await rate();
    checks.returnsToBaseline=card.dataset.coboShaderBoost==='false' && Math.abs(timing.exit-1)<.35 && +canvas.dataset.time>before;
    // A touch tap never boosts, so nothing can stay stuck in hover.
    card.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'touch'}));
    await wait(100);
    checks.touchNoBoost=card.dataset.coboShaderBoost==='false';
    card.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'touch'}));
  }
  checks.heroUnchanged=hero?.dataset.motion===heroMotion;
  // Offscreen pauses the footer loop.
  window.scrollTo({top:0,behavior:'instant'});
  await wait(300);
  checks.pausesOffscreen=!webgl || (reduced ? canvas.dataset.motion==='reduced' : canvas.dataset.motion==='paused');
  return {width:innerWidth,reduced,renderer:canvas.dataset.renderer,timing,checks,passed:Object.values(checks).every(Boolean)};
}

export async function runNoScriptCheck() {
  const frame=document.createElement('iframe');
  frame.setAttribute('sandbox','allow-same-origin');
  frame.title='Temporary CoBo QA without scripts';
  frame.style.cssText='position:fixed;inset:0;width:390px;height:844px;border:0;z-index:9999';
  frame.src='/';
  await new Promise(resolve=>{frame.onload=resolve;document.body.append(frame);});
  try {
    const doc=frame.contentDocument,view=frame.contentWindow;
    const initiallyOpen=doc.querySelectorAll('details[open]').length;
    doc.querySelector('details summary').click();
    return {
      uninitialized:!doc.body.dataset.coboMotion,
      defaults:[...doc.querySelectorAll('[data-cobo-tabs]')].map(group=>({
        group:group.dataset.coboTabs,active:group.dataset.coboActive,
        visiblePanels:[...group.querySelectorAll('[data-cobo-panel]')].filter(panel=>view.getComputedStyle(panel).display!=='none').length,
        controlsHidden:view.getComputedStyle(group.querySelector('[data-cobo-segments]')).visibility==='hidden',
      })),
      faqInitiallyCollapsed:initiallyOpen===0,
      faqOpensNatively:doc.querySelectorAll('details[open] [data-cobo-answer]').length===1,
    };
  } finally {frame.remove();}
}
