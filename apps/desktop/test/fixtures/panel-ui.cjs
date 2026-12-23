const { app } = require("electron");
const http = require("node:http");
const assert = require("node:assert/strict");
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");

module.exports = async ({ window, evaluate, ui, until }) => {
  const site = http.createServer((_req, res) => { res.setHeader("Content-Type", "text/html"); res.end("<!doctype html><title>Foundry Virtual Tabletop</title><h1>Foundry test page</h1>"); });
  await new Promise(resolve => site.listen(0, "127.0.0.1", resolve));
  const port = site.address().port, target = `http://127.0.0.1:${port}/game`;
  await new Promise(resolve => site.close(resolve));
  let attempts = 0;
  const observe = (_event, contents) => {
    const load = contents.loadURL.bind(contents);
    contents.loadURL = (url, ...args) => { if (url === target) attempts++; return load(url, ...args); };
  };
  app.on("web-contents-created", observe);
  const host = globalThis.__arcaneHosts.prep.activeHost;
  try {
    assert.equal((await evaluate('window.arcane.openPanel(panelActionContext())')).ok, true);
    await ui('panelOpen === true');
    const result = await host.openFoundry(target);
    assert.equal(result.ok, false); assert.equal(attempts, 1, "one explicit open navigates only once before showing the failure page");
    const contents = host.getFoundryView().webContents;
    assert.ok(contents.getURL().includes("foundry-unavailable.html"));
    assert.equal(await contents.executeJavaScript('document.querySelector("p").textContent'), await evaluate('t("panel.connectionFailed")'));
    assert.equal(await evaluate('document.querySelector("#panel-command, #activity-bar, #activity-jump")'), null);
    assert.deepEqual(await evaluate('["surface-ctl", "surface-pill", "surface-compact-btn"].map(id => Boolean(document.getElementById(id)))'), [true, true, true]);
    const output = path.resolve(__dirname, "../../docs/interaction-evidence"); mkdirSync(output, { recursive: true });
    // 只记页面相对地址:file:// 的绝对路径带着本机用户目录,证据文件入库会把它带进仓库。
    const failureUrl = new URL(contents.getURL());
    const failurePage = `${path.basename(failureUrl.pathname)}${failureUrl.search}`;
    writeFileSync(path.join(output, "foundry-failure.json"), JSON.stringify({ attempts, url: failurePage, message: await contents.executeJavaScript('document.body.innerText') }, null, 2));
    await new Promise(resolve => site.listen(port, "127.0.0.1", resolve));
    // Same host entry point used by the agent; recovery replaces the failure document.
    assert.equal((await host.openFoundry(target)).ok, true);
    assert.equal(contents.getURL(), target);
    assert.equal(await contents.executeJavaScript('document.querySelector("h1").textContent'), "Foundry test page");
    await new Promise(resolve => site.close(resolve));
    assert.equal((await host.openFoundry(target + "?offline=1")).ok, true, "healthy same-origin page is not needlessly navigated");
    const failedReload = await evaluate('window.arcane.reloadPanel(panelActionContext())');
    assert.equal(failedReload?.ok, false, "reload reports the connection failure");
    await until(() => contents.getURL().includes("foundry-unavailable.html"), `reload presents the unavailable page: ${JSON.stringify(failedReload)}`);
    await new Promise(resolve => site.listen(port, "127.0.0.1", resolve));
    const recoveredReload = await evaluate('window.arcane.reloadPanel(panelActionContext())');
    assert.equal(recoveredReload?.ok, true, "reload recovers once Foundry is reachable again");
    assert.equal(contents.getURL(), target, "reload uses the original URL, not the local failure page");
    assert.equal(await contents.executeJavaScript('document.querySelector("h1").textContent'), "Foundry test page");
  } finally { app.off("web-contents-created", observe); site.close(); }
};
