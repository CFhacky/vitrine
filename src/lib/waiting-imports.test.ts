import test from "node:test";
import assert from "node:assert/strict";
import { enqueue, readWaiting } from "./waiting-imports.ts";

test("waiting imports preserve separate ranges and suppress exact duplicates after reload",()=>{
  const first={url:"https://example.org/chapter-1",from:"1",to:"10"};
  const second={...first,from:"11",to:"20"};
  const restored=readWaiting(JSON.stringify(enqueue([first],second)));
  assert.deepEqual(enqueue(restored,first),[first,second]);
  assert.deepEqual(readWaiting(null),[]);
});
test("reject malformed stored queue entries",()=>{
  assert.throws(()=>readWaiting('[{"url":null}]'));
  assert.throws(()=>enqueue([],{url:"",from:"",to:""}));
});
