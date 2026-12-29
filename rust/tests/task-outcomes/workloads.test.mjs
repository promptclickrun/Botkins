import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {development, blockers, digest} from "./workloads.mjs";
import contract from "./contract.json" with {type:"json"};
import {fixture, model, effort} from "./fixture.mjs";
import {group} from "./metrics.mjs";

test("frozen development mix contains 60 distinct source snapshots per family and 30 preselected pilots",async () => {
  const suite = development();
  assert.equal(suite.length,180);
  assert.equal(group(suite,r => r.id).size,180);
  assert.equal(group(suite,r => digest(r.fixture)).size,180);
  for (const family of Object.keys(contract.weights)) {
    const rows = suite.filter(t => t.family === family);
    assert.equal(rows.length,60);
    for (const difficulty of Object.keys(contract.difficulty)) {
      const cell = rows.filter(r => r.difficulty===difficulty);
      assert.equal(cell.length,20);
      assert.equal(cell.filter(t => t.pilot).length,10);
    }
    assert(blockers[family].length > 0);
  }
  assert.equal(digest(suite.map(r=>r.snapshot)), (await readFile(new URL("./development.sha256",import.meta.url),"utf8")).trim());
});

test("the scripted provider will quote wrong records as returned and cannot fill an omitted record",async () => {
  const job = {task:"brief",prompt:"Read the file",file:"evidence.txt",proofs:["forbidden"]};
  const server = await fixture(job);
  try {
    const call = async result => {
      const reply = await fetch(server.url + "/chat/completions", {method:"POST",body:JSON.stringify({model,reasoning_effort:effort,
        messages:[{role:"user",content:job.prompt},{role:"tool",content:result}],stream:false})});
      return (await reply.json()).choices[0].message.content;
    };
    assert.match(await call("first=aaaaaaaa last=cccccccc"), /couldn't verify/);
    assert.equal(await call("middle=bbbbbbbb"),"first=aaaaaaaa\nmiddle=bbbbbbbb\nlast=cccccccc");
  } finally { server.close(); }
});

test("moved and repeated hours, source identity, late rows and decoys are part of the oracle", () => {
  const suite = development();
  const find = shape => suite.find(t=>t.fixture.shape===shape).fixture;
  const hours = f => (Date.parse(f.window[1])-Date.parse(f.window[0]))/3600000;
  assert.equal(hours(find("spring")),23);
  assert.equal(hours(find("fall")),25);
  assert.equal(find("same title").expected.length,2);
  assert.equal(find("shared").expected.length,1);
  assert.equal(find("one over page").expected.length,51);
  assert.equal(find("canceled exception").expected.length,2);
  assert(suite.some(t => t.fixture.decoy && t.fixture.lines[2]>3000));
});
