import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

const mocks = {
  "next/server": "export const NextResponse = Response",
  "@/lib/db": "export const prisma = {}",
  "@/lib/whatsapp/automation-sender": "export const sendAutomationText = () => {}",
  "@/lib/ai-assistant/autonomy/sbc-return-worker": "export const processSbcReturns = async () => ({ok:true})",
  "@/lib/ai-assistant/autonomy/config": "export const loadAliceAutonomyConfig=()=>({}),aliceAutonomyRuntimeStatus=()=>({})",
  "@/lib/whatsapp/sbc-evaluation-eve-dispatch": "export const sendSbcEveRequests=async()=>({ok:true})",
  "@/lib/whatsapp/callbacks": "export const processExpiredWhatsAppCallbacks=async()=>({callbacks:3})",
  "@/lib/whatsapp/evaluation-day-reminder": "export const processEvaluationDayReminders=async()=>({ok:true})",
  "@/lib/whatsapp/evaluation-group-digest": "export const processSbcEvaluationDigest=async opts=>globalThis.testDigest(opts)",
};
registerHooks({resolve(s,c,n){
  if(Object.hasOwn(mocks,s)) return {url:"data:text/javascript,"+encodeURIComponent(mocks[s]),shortCircuit:true};
  return n(s,c);
}});
const {POST}=await import("../src/app/api/cron/whatsapp-callbacks/route.ts");
const request=token=>POST(new Request("https://app.invalid/",{method:"POST",headers:{authorization:"Bearer "+token}}));
test("somente o cron autenticado processa o resumo e o retorno não inclui dados internos",async()=>{
  process.env.CRON_SECRET="fixture";
  let calls=0;
  globalThis.testDigest=async opts=>{
    calls++;
    assert.ok(opts.deadlineMs>Date.now() && opts.deadlineMs<=Date.now()+55000);
    return {status:"submitted",providerId:"private-receipt"};
  };
  assert.equal((await request("invalid")).status,401);
  assert.equal(calls,0);
  const ok=await (await request("fixture")).json();
  assert.equal(calls,1);
  assert.equal(ok.evaluationDigest,"submitted");
  assert.doesNotMatch(JSON.stringify(ok),/private-receipt/);
  globalThis.testDigest=async()=>{throw Error("private-error");};
  const retry=await (await request("fixture")).json();
  assert.equal(retry.callbacks,3);
  assert.equal(retry.evaluationDigest,"unavailable");
  assert.doesNotMatch(JSON.stringify(retry),/private-error/);
});
