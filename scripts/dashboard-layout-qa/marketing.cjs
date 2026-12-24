const assert = require("node:assert/strict");
const fs = require("node:fs");
const { connect } = require("../quick-reply-qa/browser.cjs");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const browser = await connect("about:blank");
  try {
    async function until(expression) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const value = await browser.evaluate(expression);
        if (value) return value;
        await wait(50);
      }
      throw Error(`Fixture timed out: ${expression}`);
    }
    async function clickText(text) {
      await browser.evaluate(`(() => { const button = [...document.querySelectorAll('button')].find(item => item.textContent.trim() === ${JSON.stringify(text)}); if (!button || button.disabled) throw Error('Button unavailable'); button.click(); })()`);
    }
    await browser.cmd("Page.navigate", { url: process.env.RM_QA_ORIGIN });
    await until(`document.body?.textContent.includes('Catalogue controls')`);
    await browser.evaluate(`sessionStorage.clear(); sessionStorage.setItem('fixture:lose-first','yes')`);
    await browser.cmd("Page.reload");
    await until(`!!document.querySelector('[data-marketing-listing="10"]')`);
    await browser.evaluate(`document.querySelector('[data-marketing-listing="10"]').click()`);
    await until(`document.querySelector('[data-testid="save-marketing-listing-tags"]')?.disabled === false`);
    await browser.evaluate(`(() => { const button = document.querySelector('[data-testid="save-marketing-listing-tags"]'); button.click(); button.click(); })()`);
    await until(`window.__marketingQa?.calls().length === 1 && document.body?.textContent.includes('The save could not be confirmed')`);
    const first = await browser.evaluate(`window.__marketingQa.calls()[0].args`);
    assert.match(first.requestId, /^[0-9a-f-]{36}$/i);
    assert.equal(first.changes.length, 1);
    await browser.cmd("Page.reload");
    await until(`document.body?.textContent.includes('Retry saved request')`);
    await clickText("Retry saved request");
    await until(`window.__marketingQa?.calls().length === 2 && document.body?.textContent.includes('confirmed or reviewed on the customer site')`);
    const second = await browser.evaluate(`window.__marketingQa.calls()[1].args`);
    assert.deepEqual(second, first, "reload and retry must preserve the exact request identity and changes");
    await browser.evaluate(`window.__marketingQa.setStatus('synced')`);
    await until(`document.querySelector('[data-testid="marketing-batch-recovery"]')?.textContent.includes('customer basket is updated')`);
    await clickText("Done");
    await until(`!document.querySelector('[data-testid="marketing-batch-recovery"]') && document.body?.textContent.includes('customer-site update is confirmed')`);
    assert.equal(await browser.evaluate(`sessionStorage.getItem('rmv2:marketing-batch:v1')`), null);

    await browser.evaluate(`sessionStorage.clear()`);
    await browser.cmd("Page.reload");
    await until(`!!document.querySelector('[data-marketing-listing="10"]')`);
    await browser.evaluate(`document.querySelector('[data-marketing-listing="10"]').click()`);
    await clickText("Save 1 change");
    await until(`document.body?.textContent.includes('confirmed or reviewed on the customer site')`);
    await browser.evaluate(`sessionStorage.removeItem('rmv2:marketing-batch:v1')`);
    await browser.cmd("Page.reload");
    await until(`document.body?.textContent.includes('Recent marketing requests still processing or needing review')`);
    await browser.evaluate(`([...document.querySelectorAll('button')].find(item => item.textContent.trim().startsWith('0 of 1 saved'))).click()`);
    await until(`document.body?.textContent.includes('confirmed or reviewed on the customer site')`);
    await browser.evaluate(`window.__marketingQa.setStatus('needs_review')`);
    await until(`document.body?.textContent.includes('Retry customer-site update')`);
    for (const width of [320, 390, 1280]) {
      await browser.cmd("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 768 });
      await browser.evaluate(`document.querySelector('[data-testid="marketing-batch-recovery"]').scrollIntoView({block:'center'})`);
      await wait(100);
      const layout = await browser.evaluate(`({width: document.documentElement.scrollWidth, searchWidth: document.querySelector('[aria-label="Search imported listings"]').getBoundingClientRect().width, text: document.querySelector('[data-testid="marketing-batch-recovery"]').innerText})`);
      assert.ok(layout.width <= width, `horizontal overflow at ${width}: ${layout.width}`);
      if (width < 640) assert.ok(layout.searchWidth >= width - 90, `search control is too narrow at ${width}: ${layout.searchWidth}`);
      assert.match(layout.text, /could not be completed/);
      fs.writeFileSync(`${process.env.RM_QA_OUTPUT}/marketing-recovery-${width}.png`, Buffer.from((await browser.cmd("Page.captureScreenshot", { format: "png" })).data, "base64"));
    }
    await clickText("Retry customer-site update");
    await until(`document.body?.textContent.includes('confirmed or reviewed on the customer site')`);
    await browser.evaluate(`window.__marketingQa.setStatus('superseded')`);
    await until(`document.body?.textContent.includes('Some listings changed after this request')`);
    await clickText("Review current listings");
    await until(`!document.querySelector('[data-testid="marketing-batch-recovery"]')`);
    await until(`document.body?.textContent.includes('Recent marketing requests still processing or needing review')`);
    await browser.evaluate(`([...document.querySelectorAll('button')].find(item => item.textContent.trim().startsWith('0 of 1 saved'))).click()`);
    await until(`document.body?.textContent.includes('Mark reviewed and close')`);
    await clickText("Mark reviewed and close");
    await until(`!!document.body && !document.querySelector('[data-testid="marketing-batch-recovery"]') && !document.body.textContent.includes('Recent marketing requests still processing or needing review')`);

    await browser.evaluate(`sessionStorage.clear()`);
    await browser.cmd("Page.reload");
    await until(`!!document.querySelector('[data-marketing-listing="10"]')`);
    await browser.evaluate(`(() => { const original = Storage.prototype.setItem; Storage.prototype.setItem = function(key, value) { if (key === 'rmv2:marketing-batch:v1') throw Error('fixture storage disabled'); return original.call(this, key, value); }; document.querySelector('[data-marketing-listing="10"]').click(); })()`);
    await clickText("Save 1 change");
    await until(`document.body?.textContent.includes('Enable browser session storage')`);
    assert.deepEqual(await browser.evaluate(`window.__marketingQa.calls()`), []);
    console.log("PASS marketing recovery UI: double click, lost response, reload/replay, review, superseded state and blocked storage; fixture only.");
  } finally { browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
