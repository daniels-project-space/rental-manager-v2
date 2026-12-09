const {connect}=require('../quick-reply-qa/browser.cjs');
const fs=require('node:fs'),assert=require('node:assert/strict');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
 const receipts=[];
 const cashOnly = process.env.RM_QA_WEBSITE_CASH === "1";
 for(const width of cashOnly ? [1440,1024,768,390,320] : [1440,1024,768,390]) {
  const c=await connect('about:blank');
  c.on(m=>{if(m.method==='Runtime.exceptionThrown') console.error(JSON.stringify(m.params));});await c.cmd('Runtime.enable');
  await c.cmd('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<768});
  await c.cmd('Page.navigate',{url:process.env.RM_QA_ORIGIN}); await pause(1600);
  const ev=x=>c.evaluate(x);
  if (cashOnly) {
    const summary = `[...document.querySelectorAll('summary')].find(el=>el.textContent.trim()==='Website cash by transaction date')`;
    assert.ok(await ev(`location.origin===${JSON.stringify(process.env.RM_QA_ORIGIN)} && location.pathname==='/' && !!window.__layout && [...document.querySelectorAll('h2,h3')].some(el=>el.textContent==='Lifetime Revenue')`));
    await ev(`document.fonts.ready.then(()=>true)`);
    const fonts = await ev(`(()=>{const s=${summary};return {summary:getComputedStyle(s).fontFamily, body:getComputedStyle(document.body).fontFamily, size:getComputedStyle(s).fontSize}})()`);
    assert.equal(fonts.summary, fonts.body);
    assert.equal(fonts.size, '12px');
    assert.equal(await ev(`(${summary}).parentElement.open`), false);
    await ev(`(${summary}).click();(${summary}).scrollIntoView({block:'start'})`);
    await pause(200);
    const cash = await ev(`(()=>{const d=(${summary}).parentElement;return {text:d.innerText,width:d.clientWidth,scrollWidth:d.scrollWidth,pageWidth:document.documentElement.scrollWidth}})()`);
    assert.match(cash.text, /Oct 26.*£0.00.*£20.00.*-£20.00.*£40.00/s);
    assert.match(cash.text, /Sep 26.*£70.00.*£0.00.*£70.00/s);
    assert.match(cash.text, /Undated cash.*Verified net £5.00.*Booking receipts £20.00/s);
    assert.ok(cash.scrollWidth<=cash.width+1 && cash.pageWidth<=width+1, `Cash table overflows at ${width}px`);
    assert.ok(await ev(`(()=>{const cell=(${summary}).parentElement.querySelector('tbody tr td:nth-of-type(3)');const range=document.createRange();range.selectNodeContents(cell);return range.getClientRects().length===1})()`), 'Negative amount stays on one line');
    const shot = await c.cmd('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(`${process.env.RM_QA_OUTPUT}/website-cash-${width}.png`,Buffer.from(shot.data,'base64'));
    await ev(`(${summary}).click()`);
    assert.equal(await ev(`(${summary}).parentElement.open`), false);
    receipts.push({width, checks: 9, fonts});
    await c.close();
    continue;
  }
  assert.deepEqual(await ev('window.__layout.DEFAULT_PANEL_ORDER.slice(0,5)'),['stats-grid','lifetime','reply-inbox','live-calendar','return-hub']);
  assert.ok(await ev('window.__layout.DEFAULT_HIDDEN_PANELS.includes("calendar-strip") && window.__layout.stats.includes("conversation_funnel")'));
  assert.equal(await ev('document.querySelector("section[aria-label]").textContent.includes("DB Cinema Web")'),false);
  assert.equal(await ev('document.body.style.overflow'), '');
  const assertNoOverlap = async () => {
    const bounds = await ev('[...document.querySelector("main > div.grid").children].map(e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom}})');
    for (let i=0;i<bounds.length;i++) for(let j=i+1;j<bounds.length;j++) {
      const a=bounds[i],b=bounds[j];
      assert.ok(!(Math.min(a.right,b.right)-Math.max(a.x,b.x)>1 && Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y)>1), `Widgets ${i}/${j} overlap at ${width}px`);
    }
    assert.ok(await ev('document.querySelector("main > div.grid").getBoundingClientRect().bottom >= Math.max(...[...document.querySelector("main > div.grid").children].map(e=>e.getBoundingClientRect().bottom))'));
  };
  await assertNoOverlap();
  const verifyPacking = async () => {
    const g = await ev(`(()=>{const slots=[...document.querySelectorAll('[data-packing-fixture]')];return slots.map(e=>{const r=e.querySelector('[data-packing-content]').getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,span:e.style.gridRow}})})()`);
    assert.ok(g[2].y < g[0].bottom, 'short cards must backfill beside the tall card');
    assert.ok(g[2].y-g[1].bottom >= 10 && g[2].y-g[1].bottom <= 14, 'packing must leave only the configured gap');
    for(let i=0;i<g.length;i++) for(let j=i+1;j<g.length;j++) assert.ok(!(Math.min(g[i].right,g[j].right)-Math.max(g[i].x,g[j].x)>1 && Math.min(g[i].bottom,g[j].bottom)-Math.max(g[i].y,g[j].y)>1),'packing content overlaps');
    assert.ok(g.every(r=>r.span.startsWith('auto / span')), 'both legacy row lines are reset');
  };
  await verifyPacking();
  await ev(`document.querySelector('[data-packing-fixture="1"] [data-packing-content]').style.height='140px'`); await pause(150); await verifyPacking();
  await ev(`document.querySelector('[data-packing-fixture="1"] [data-packing-content]').style.height='90px'`); await pause(150); await verifyPacking();
  for(const resizedWidth of [390,1440,width]) {
    await c.cmd('Emulation.setDeviceMetricsOverride',{width:resizedWidth,height:1000,deviceScaleFactor:1,mobile:resizedWidth===390}); await pause(150); await verifyPacking(); await assertNoOverlap();
  }
  for(const [label,count] of [['Add packing card',7],['Hide packing card',5],['Reset packing cards',6]]) {
    await ev(`[...document.querySelectorAll('[data-packing-tests] button')].find(b=>b.textContent===${JSON.stringify(label)}).click()`); await pause(150);
    assert.equal(await ev('document.querySelectorAll("[data-packing-fixture]").length'),count); await verifyPacking();
  }
  const pill = await ev('(()=>{const r=document.querySelector("[data-utility-bar] button").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
  await c.cmd('Input.dispatchMouseEvent',{type:'mouseMoved',...pill});await pause(100);
  assert.equal(await ev('document.querySelector("[data-utility-bar] button").getAttribute("aria-expanded")'),'true');
  await c.cmd('Input.dispatchMouseEvent',{type:'mouseMoved',x:0,y:900});await pause(100);
  assert.equal(await ev('document.querySelector("[data-utility-bar] button").getAttribute("aria-expanded")'),'false');
  for (const label of ['Vacation Mode','To-Do','Insurance Claims']) {
    await ev(`[...document.querySelectorAll('[data-utility-bar] button')].find(b=>b.textContent.startsWith(${JSON.stringify(label)})).click()`);await pause(80);
    assert.equal(await ev(`[...document.querySelectorAll('[data-utility-bar] button')].find(b=>b.textContent.startsWith(${JSON.stringify(label)})).getAttribute('aria-expanded')`),'true');
    await assertNoOverlap();
    await ev(`[...document.querySelectorAll('[data-utility-bar] button')].find(b=>b.getAttribute('aria-label')===${JSON.stringify('Close '+label)}).click()`);await pause(80);
  }
  await ev('document.querySelector("details summary").click()');await pause(100);await assertNoOverlap();
  await ev('document.querySelector("details summary").click()');await pause(100);await assertNoOverlap();

  assert.equal(await ev('document.querySelector("[data-auto-packing-grid]").dataset.packing'),"masonry");
  await ev('document.querySelector("select").value="7"');

  assert.equal(await ev('document.querySelector(".gantt-embedded [aria-label=Close]")'),null);
  await ev('[...document.querySelectorAll(".gantt-embedded button")].find(b=>b.textContent.includes("Prev Week")).click()');await pause(150);
  await ev('[...document.querySelectorAll(".gantt-embedded button")].find(b=>b.textContent==="Today").click()');await pause(150);
  const initial=await ev('document.querySelector(".gantt-embedded h2").nextElementSibling.textContent');
  await ev('[...document.querySelectorAll(".gantt-embedded button")].find(b=>b.textContent.includes("Next Week")).click()'); await pause(200);
  assert.notEqual(await ev('document.querySelector(".gantt-embedded h2").nextElementSibling.textContent'),initial);
  await ev('[...document.querySelectorAll(".gantt-embedded button")].find(b=>b.textContent==="Today").click()'); await pause(200);
  assert.equal(await ev('document.querySelector(".gantt-embedded h2").nextElementSibling.textContent'),initial);
  await ev('[...document.querySelectorAll(".gantt-embedded button")].find(b=>b.textContent.trim()==="Leo").click()');await pause(100);
  assert.equal(await ev('[...document.querySelectorAll(".gantt-embedded button")].find(b=>b.textContent.trim()==="Leo").getAttribute("aria-pressed")'),'true');
  // Restore All after proving account filtering, then inspect actual handover UI.
  await ev('[...document.querySelectorAll(".gantt-embedded button")].find(b=>b.textContent.trim()==="All").click()');await pause(100);
  const calendarProof=await ev(`(()=>{const root=document.querySelector('.gantt-embedded');const names=[...root.querySelectorAll('[data-calendar-bar-name]')];const clocks=[...root.querySelectorAll('[data-calendar-endpoint]')];return {text:root.textContent,names:names.map(e=>({text:e.textContent,width:e.clientWidth,scrollWidth:e.scrollWidth,height:e.clientHeight,scrollHeight:e.scrollHeight})),clocks:clocks.map(e=>({text:e.textContent,title:e.title,width:e.clientWidth,scrollWidth:e.scrollWidth}))}})()`);
  assert.ok(calendarProof.names.length>=5);
  const sharedImageProof=await ev(`(()=>{const images=[...document.querySelectorAll('.gantt-embedded img')];return images.map(image=>({src:image.getAttribute('src'),title:image.title}))})()`);
  assert.equal(sharedImageProof.filter(image=>image.src==='/gear1.png').length,1,JSON.stringify(sharedImageProof));
  assert.ok(sharedImageProof.some(image=>image.src==='/gear1.png' && image.title.includes('Sony FX6') && image.title.includes('Fixture lens')),JSON.stringify(sharedImageProof));
  assert.equal(sharedImageProof.filter(image=>image.src==='/gear2.png').length,1,JSON.stringify(sharedImageProof));
  assert.ok(calendarProof.names.every(m=>m.scrollWidth<=m.width+1 && m.scrollHeight<=26),JSON.stringify(calendarProof));
  assert.ok(calendarProof.clocks.some(c=>c.title.includes('reported, not confirmed')));
  assert.ok(calendarProof.clocks.some(c=>c.title.includes('time not recorded')));
  assert.ok(calendarProof.clocks.every(c=>c.scrollWidth<=c.width+1));
  assert.ok(!calendarProof.text.includes('no return time yet'));
  assert.ok(!calendarProof.text.includes('Reported · not confirmed'));
  const compactBars=await ev(`(()=>{const bars=[...document.querySelectorAll('[data-calendar-bar]')];return bars.map(b=>{const name=b.querySelector('[data-calendar-bar-name]');return {height:b.getBoundingClientRect().height,width:b.getBoundingClientRect().width,name:name?.textContent,font:name?parseFloat(getComputedStyle(name).fontSize):null,clocks:[...b.querySelectorAll('[data-calendar-endpoint]')].map(e=>({font:parseFloat(getComputedStyle(e).fontSize),width:e.getBoundingClientRect().width}))}})})()`);
  assert.ok(compactBars.every(b=>b.height<=36), 'calendar must keep compact bars');
  assert.ok(compactBars.flatMap(b=>b.clocks).every(c=>c.font>=12 && c.width===62), 'endpoint clocks must remain readable and reserved at the bar ends');
  if(width>=1024) assert.ok(compactBars.some(b=>b.width>400 && b.font>=14), 'wide bars must scale the renter name up');
  assert.equal(await ev('document.querySelectorAll("[data-calendar-handover],[data-calendar-agenda]").length'),0);
  for(const scrollLeft of [0,180,400,0]) {
    await ev(`document.querySelector('[data-calendar-viewport]').scrollLeft=${scrollLeft}`);await pause(120);
    const fit=await ev(`(()=>{const viewport=document.querySelector('[data-calendar-viewport]').getBoundingClientRect();return [...document.querySelectorAll('[data-calendar-name-placement="bar"],[data-calendar-endpoint]')].map(e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,viewportLeft:viewport.left,viewportRight:viewport.right,text:e.textContent}})})()`);
    assert.ok(fit.length>0);
    assert.ok(fit.every(r=>r.left>=r.viewportLeft-1 && r.right<=r.viewportRight+1),JSON.stringify({width,scrollLeft,fit}));
  }
  await ev(`document.querySelector('[data-calendar-bar]').click()`);await pause(80);
  assert.ok(await ev(`document.querySelector('.gantt-embedded [aria-label="Close detail"]')!==null`));
  await ev(`document.querySelector('.gantt-embedded [aria-label="Close detail"]').click()`);
  assert.equal(await ev(`document.querySelector('.gantt-embedded [aria-label="Close detail"]')`),null);
  const shot=async name=>fs.writeFileSync(`${process.env.RM_QA_OUTPUT}/${name}-${width}.png`,Buffer.from((await c.cmd('Page.captureScreenshot',{captureBeyondViewport:false})).data,'base64'));
  await shot('dashboard-top');
  await ev('document.querySelector(".recharts-wrapper").scrollIntoView({block:"center"})');await pause(150);
  const bar=await ev('(()=>{const e=document.querySelector(".recharts-bar-rectangle path"); if(!e) return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
  assert.ok(bar,'revenue bars render');
  await c.cmd('Input.dispatchMouseEvent',{type:'mouseMoved',...bar});await pause(300);
  assert.equal(await ev('document.querySelector("[data-revenue-bar-total]")?.textContent'),'Bar total£1,800');
  await shot('revenue-hover');
  await ev('document.querySelector(".gantt-embedded").scrollIntoView({block:"start"})');await pause(150);await shot('calendar');
  const geometry=await ev('(()=>{const c=document.querySelector(".gantt-embedded").getBoundingClientRect(); const r=document.querySelector("section[aria-label]").getBoundingClientRect(); return {calendarWidth:c.width,responseHeight:r.height,pageWidth:document.documentElement.scrollWidth,viewport:innerWidth}})()');
  assert.ok(geometry.pageWidth<=width+1,JSON.stringify(geometry));assert.ok(geometry.responseHeight<230,JSON.stringify(geometry));
  assert.ok(await ev('window.__layout.compact.every(p=>p.className==="min-w-0")'));
  await ev(`document.querySelector('[data-secondary-widget="item-revenue"]').scrollIntoView({block:'start'})`);await pause(180);
  const secondary=await ev(`(()=>{return [...document.querySelectorAll('[data-secondary-widget]')].map(e=>{const r=e.getBoundingClientRect();return {id:e.dataset.secondaryWidget,x:r.x,y:r.y,width:r.width,right:r.right,bottom:r.bottom,text:e.textContent}})})()`);
  assert.equal(secondary.length,6);
  assert.ok(secondary[0].text.includes('Sony FX6')&&secondary[0].text.includes('Show all 12 items'),'actual earnings card is loaded');
  assert.ok(secondary[1].text.includes('£4,200'),'actual value card is loaded');
  if(width>=1024) assert.ok(secondary[1].x>secondary[0].right&&Math.abs(secondary[0].y-secondary[1].y)<2,'secondary panels sit beside each other');
  else assert.ok(secondary[1].y>=secondary[0].bottom,'mobile panels remain full width');
  assert.ok(secondary.every(r=>r.x>=0&&r.right<=width),'secondary content stays inside the page');
  for(let i=0;i<secondary.length;i++) for(let j=i+1;j<secondary.length;j++) {
    const a=secondary[i],b=secondary[j];
    assert.ok(Math.min(a.right,b.right)-Math.max(a.x,b.x)<=1||Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y)<=1,`actual secondary cards ${a.id}/${b.id} overlap`);
  }
  assert.ok(secondary.every(r=>!r.text.includes('Loading')),'all six actual compact panels are populated');
  await shot('secondary-widgets');
  for(const id of ['item-cycle','scorecard','ai-insights','health-scanner']) {
    await ev(`document.querySelector('[data-secondary-widget="${id}"]').scrollIntoView({block:'start'})`);await pause(100);
    assert.ok(await ev(`(()=>{const p=document.querySelector('[data-secondary-widget="${id}"]');return p.scrollWidth<=p.clientWidth+1})()`),`${id} content overflows`);
    await shot(id);
  }
  await ev(`[...document.querySelector('[data-secondary-widget="item-revenue"]').querySelectorAll('button')].find(b=>b.textContent.includes('Show all')).click()`);await pause(180);
  assert.ok(await ev(`document.querySelector('[data-secondary-widget="item-revenue"]').textContent.includes('Fixture lens 11')`));
  const expandedSecondary=await ev(`(()=>{const a=document.querySelector('[data-secondary-widget="item-revenue"]').getBoundingClientRect(),b=document.querySelector('[data-secondary-widget="equipment-value"]').getBoundingClientRect();return Math.min(a.right,b.right)-Math.max(a.left,b.left)<=1||Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)<=1})()`);
  assert.ok(expandedSecondary,'expanding a real secondary card never overlaps its neighbor');
  receipts.push({width,...geometry,checks:17});await c.close();
 }
 fs.writeFileSync(`${process.env.RM_QA_OUTPUT}/receipt.json`,JSON.stringify({receipts,realSends:0,realRentalChanges:0},null,2));
})().catch(e=>{console.error(e);process.exit(1)});
