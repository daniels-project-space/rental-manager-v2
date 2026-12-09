const assert = require("node:assert/strict");
const fs = require("node:fs");
const { connect } = require("../quick-reply-qa/browser.cjs");

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const quoted = JSON.stringify;

(async () => {
  const browser = await connect("about:blank");
  try {
    async function until(expression) {
      for (let attempt = 0; attempt < 30; attempt++) {
        const value = await browser.evaluate(expression);
        if (value) return value;
        await wait(75);
      }
      throw Error("Condition was not met: " + expression);
    }
    const click = text => browser.evaluate(`(() => {
      const button = [...document.querySelectorAll("button")].find(node => node.textContent.trim() === ${quoted(text)});
      if (!button || button.disabled) throw Error("Button unavailable: " + ${quoted(text)});
      button.click();
    })()`);
    const product = name => browser.evaluate(`document.querySelector('[aria-label=' + CSS.escape(${quoted("Review substitutions for " + name)}) + ']').click()`);
    const field = (label, value, control = "input") => browser.evaluate(`(() => {
      const owner = [...document.querySelectorAll("dialog label")].find(node => node.firstChild.textContent.trim() === ${quoted(label)});
      const input = owner?.querySelector(${quoted(control)});
      if (!input) throw Error("Input unavailable");
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, ${quoted(value)});
      input.dispatchEvent(new Event(${quoted(control === "select" ? "change" : "input")}, { bubbles: true }));
    })()`);

    await browser.cmd("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await browser.cmd("Page.navigate", { url: process.env.RM_QA_ORIGIN });
    await until(`document.body?.textContent.includes("Sign in with the Rental Manager owner account")`);
    assert.deepEqual(await browser.evaluate("window.__substitutionQa.reads"), []);
    await browser.evaluate("window.__substitutionQa.setRole('other')");
    await until("window.__substitutionQa.reads.includes('auth:state')");
    assert.ok((await browser.evaluate("window.__substitutionQa.reads")).every(name => name === "auth:state"));

    await browser.evaluate("window.__substitutionQa.setRole('owner')");
    await until(`!!document.querySelector('[data-marketing-listing="10"]')`);
    await product("Fixture camera kit");
    await until(`document.querySelector("dialog[open]")?.textContent.includes("Seller evidence")`);
    assert.equal(await browser.evaluate(`document.querySelector('[data-marketing-listing="10"]').getAttribute("aria-pressed")`), "false");

    await click("Add substitution");
    await field("Original component", "body", "select");
    await field("Price change (£)", "5.25");
    await field("Search owned replacement inventory", "fixture");
    await until(`document.querySelector("dialog")?.textContent.includes("Fixture GM lens · 2 owned")`);
    await click("Fixture GM lens · 2 owned");
    const approvedSelector = `[...document.querySelectorAll("dialog button")].find(node => node.textContent.trim() === "Approve substitution")`;
    await until(`${approvedSelector}?.disabled === false`);
    await browser.evaluate("window.__substitutionQa.updateReview()");
    await until(`${approvedSelector}?.disabled === true`);
    assert.equal(await browser.evaluate("window.__substitutionQa.writes.length"), 0);

    await click("Reload evidence");
    await click("Add substitution");
    await field("Original component", "body", "select");
    await field("Price change (£)", "5.25");
    await field("Search owned replacement inventory", "fixture");
    await until(`document.querySelector("dialog")?.textContent.includes("Fixture GM lens · 2 owned")`);
    await click("Fixture GM lens · 2 owned");
    await until(`${approvedSelector}?.disabled === false`);
    assert.equal(await browser.evaluate(`document.querySelector("dialog").scrollWidth <= document.querySelector("dialog").clientWidth + 1`), true);
    const shot = await browser.cmd("Page.captureScreenshot", { captureBeyondViewport: false });
    fs.writeFileSync(process.env.RM_QA_OUTPUT + "/substitution-review-390.png", Buffer.from(shot.data, "base64"));
    await click("Approve substitution");
    await until(`!document.querySelector("dialog[open]")`);

    await product("Other exact kit");
    await until(`document.querySelector("dialog[open]")?.textContent.includes("Listing 20")`);
    await click("Close");
    await product("Fixture camera kit");
    await until(`document.querySelector("dialog[open]")?.textContent.includes("Eligible for the next catalogue sync")`);
    await click("Revoke this rule");
    await until(`!document.querySelector("dialog[open]")`);
    const writes = await browser.evaluate("window.__substitutionQa.writes");
    assert.deepEqual(writes, [
      { name: "hygglo_products:saveStorefrontSubstitutionReview", args: { productId: 10, expectedRevision: 1, expectedSnapshotFingerprint: "v1:" + "1".repeat(64), rules: [
        { original: { masterItemId: "body" }, replacementMasterItemId: "lens", quantityPerKit: 1, priceAdjustmentPence: 525,
          replacementSizeScore: 2, weights: [{ masterItemId: "body", weightGrams: 650 }, { masterItemId: "lens", weightGrams: 600 }] },
      ] } },
      { name: "hygglo_products:revokeStorefrontSubstitutionRule", args: { productId: 10, ruleIndex: 0, expectedRevision: 2 } },
    ]);
    fs.writeFileSync(process.env.RM_QA_OUTPUT + "/substitution-review-receipt.json", JSON.stringify({ fixtureTransport: true, writes, realStockWrites: 0, realBookingWrites: 0 }, null, 2));
    console.log("Owner substitution browser passed: visitor and other-user protection, separate controls, stale revisions, per-listing selection, approve and revoke.");
  } finally { await browser.closePage(); browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
