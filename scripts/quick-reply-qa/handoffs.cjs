/* Actual component layout; isolated transport, no real renter operations. */
const { connect } = require("./browser.cjs");
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const proof = [];
  for (const width of [1505, 1192, 1024, 768, 390, 320]) {
    const c = await connect("about:blank");
    try {
      await c.cmd("Network.enable");
      await c.cmd("Network.setBlockedURLs", {
        urls: ["*convex*", "*hygglo*", "*vercel.app*", "*dbcinemarentals.com*"],
      });
      await c.cmd("Emulation.setDeviceMetricsOverride", {
        width,
        height: 1045,
        deviceScaleFactor: 1,
        mobile: width < 768,
      });
      await c.cmd("Page.navigate", { url: process.env.RM_QA_ORIGIN });
      for (let i = 0; i < 100; i++) {
        if (
          await c.evaluate(`!!document.querySelector('[class*="handoffRail"]')`)
        )
          break;
        await pause(100);
      }
      const inspect = () =>
        c.evaluate(
          `(()=>{const rail=document.querySelector('[class*="handoffRail"]'),box=rail.getBoundingClientRect();return {width:innerWidth,railWidth:box.width,overflow:document.documentElement.scrollWidth-innerWidth,cards:[...rail.querySelectorAll('button')].map(card=>{const r=card.getBoundingClientRect(),n=card.querySelector('[class*="handoffRenter"]'),nr=n.getBoundingClientRect(),timing=card.querySelector('[class*="handoffTiming"]').getBoundingClientRect(),identity=card.querySelector('[class*="handoffIdentity"]').getBoundingClientRect();return {name:n.textContent,visible:nr.width>0&&nr.height>0,nameFits:n.scrollWidth<=n.clientWidth,time:card.querySelector('time').textContent,height:r.height,inside:nr.left>=r.left&&nr.right<=r.right&&identity.bottom<=r.bottom+1,noOverlap:nr.bottom<=timing.top+1&&timing.bottom<=identity.top+1}})}})()`,
        );
      const check = async (stage) => {
        const p = await inspect();
        assert(p.overflow <= 1, JSON.stringify(p));
        assert(p.cards.length === 2);
        assert(
          p.cards.every(
            (x) =>
              x.visible &&
              x.nameFits &&
              x.inside &&
              x.noOverlap &&
              x.height <= 100 &&
              /\d\d:\d\d/.test(x.time),
          ),
          JSON.stringify(p),
        );
        proof.push({ stage, ...p });
        await c.evaluate(
          `document.querySelector('[class*="handoffRail"]').scrollIntoView({block:'start'})`,
        );
        await pause(100);
        fs.writeFileSync(
          `${process.env.RM_QA_OUTPUT}/handoffs-${stage}-${width}.png`,
          Buffer.from((await c.cmd("Page.captureScreenshot")).data, "base64"),
        );
      };
      await check("queue");
      await c.evaluate(
        `document.querySelector('[aria-label="pickup with Marcus Lee"]').click()`,
      );
      await pause(200);
      assert(
        await c.evaluate(
          `!!document.querySelector('[aria-label="Close conversation"]')`,
        ),
        "Card must open the conversation",
      );
      if (width >= 900) await check("chat-open");
      await c.evaluate(
        `document.querySelector('[aria-label="Close conversation"]').click()`,
      );
      await pause(150);
      await check("closed");
      await c.evaluate(
        `document.querySelector('[aria-label="return with Priya Sharma"]').scrollIntoView({block:'nearest',inline:'nearest'});document.querySelector('[aria-label="return with Priya Sharma"]').click()`,
      );
      await pause(150);
      assert(
        await c.evaluate(
          `!!document.querySelector('[aria-label="Conversation with Priya Sharma"]')`,
        ),
        "Return card must open its own conversation",
      );
      await c.evaluate(
        `document.querySelector('[aria-label="Close conversation"]').click()`,
      );
      await pause(100);
      await c.evaluate(
        `{window.__fixture.handoffCases=[{thread_id:'not-in-queue-one',renter_name:'Jolene Brian Enniful',items:['Full Boom Mic Kit – Sennheiser MKE 600, recorder and accessories'],kind:'pickup',date:'14 May',time:'17:00',minutes_away:-17},{thread_id:'not-in-queue-two',renter_name:'Oluwatobi Olayisade',items:['Sony A7 V Camera 4K + 70–200mm lens, batteries, charger and carry case'],kind:'return',date:'14 May',time:'16:45',minutes_away:-32}];window.__fixture.changed();}`,
      );
      await pause(100);
      await check("unmatched");
      assert(
        await c.evaluate(
          `(()=>{const rail=document.querySelector('[class*="handoffRail"]');return [...rail.querySelectorAll('button')].every(card=>{const n=card.querySelector('[class*="handoffRenter"]').textContent;return card.innerText.split(n).length===2&&card.scrollWidth<=card.clientWidth+1})})()`,
        ),
        "Unmatched cards must not repeat names or spill equipment text",
      );
      if (width === 1505 || width === 390) {
        await c.evaluate(`(()=>{
          const row = window.__fixture.rows[1];
          row.thread_id = 'dbcinema:fixture1';
          const periods = [
            ['return', '14:00', 'Sony FX3', 2, -15],
            ['pickup', '14:30', 'GM Lens', 1, 15],
            ['pickup', '14:45', 'Light stand', 2, 30],
          ];
          window.__fixture.handoffCases = periods.map(([kind, time, name, qty, minutes_away]) => ({
            thread_id: row.thread_id, account_slug: row.account_slug, renter_name: row.renter_name,
            kind, time, minutes_away, date: '2026-10-05',
            items: [qty > 1 ? name + ' ×' + qty : name], gear: [{name, qty, image_url: null}],
          }));
          window.__fixture.changed();
        })()`);
        await pause(150);
        const labels = await c.evaluate(`Array.from(document.querySelectorAll('[class*="handoffCard"]'), card => ({
          label: card.getAttribute('aria-label'), gear: card.querySelector('[class*="handoffEquipment"]')?.textContent,
          fits: card.scrollWidth <= card.clientWidth + 1 &&
            card.querySelector('[class*="handoffIdentity"]').getBoundingClientRect().bottom < card.getBoundingClientRect().bottom,
        }))`);
        assert.deepEqual(labels, [
          { label: 'return with Priya Sharma, 14:00, Sony FX3 ×2', gear: 'Sony FX3 ×2', fits: true },
          { label: 'pickup with Priya Sharma, 14:30, GM Lens', gear: 'GM Lens', fits: true },
          { label: 'pickup with Priya Sharma, 14:45, Light stand ×2', gear: 'Light stand ×2', fits: true },
        ]);
        await c.evaluate(`document.querySelector('[class*="handoffRail"]').scrollIntoView({block:'start'})`);
        for (const [index, { label }] of labels.entries()) {
          const findCard = `Array.from(document.querySelectorAll('[class*="handoffCard"]')).find(card => card.getAttribute('aria-label') === ${JSON.stringify(label)})`;
          await c.evaluate(`${findCard}.scrollIntoView({block:'nearest',inline:'start'})`);
          await pause(100);
          fs.writeFileSync(`${process.env.RM_QA_OUTPUT}/handoffs-website-${width}-${index + 1}.png`,
            Buffer.from((await c.cmd('Page.captureScreenshot')).data, 'base64'));
          await c.evaluate(`${findCard}.click()`);
          await pause(150);
          assert(await c.evaluate(`!!document.querySelector('[aria-label="Conversation with Priya Sharma"]')`));
          await c.evaluate(`document.querySelector('[aria-label="Close conversation"]').click()`);
          await pause(100);
        }
        proof.push({ stage: 'website-exact', width, labels });
      }
      assert.equal(
        await c.evaluate(
          `window.__calls.filter(x=>x.name.includes('send')||x.name.includes('apply')).length`,
        ),
        0,
      );
    } finally {
      await c.closePage();
      c.close();
    }
  }
  fs.writeFileSync(
    process.env.RM_QA_OUTPUT + "/handoffs-proof.json",
    JSON.stringify(proof, null, 2),
  );
  console.log(
    "Handoff formatting and open/close passed at six widths; no sends or rental changes.",
  );
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
