import {afterEach,describe,expect,test,vi} from "vitest";
const fixture = vi.hoisted(() => {
  let members=[], profiles=new Map(), problem, sends=[];
  const db={
    collection(name){return {limit:n=>({name,n}),doc:id=>({id})};},
    async runTransaction(fn,options){
      if(options?.readOnly!==true||problem==="query") throw Error("synthetic campus authority unavailable");
      return fn({
        async get(q){return {docs:members.slice(0,q.n).map(id=>({id}))};},
        async getAll(...refs){
          if(problem==="profile") throw Error("synthetic campus authority unavailable");
          return refs.map(({id})=>({id,exists:profiles.has(id),data:()=>profiles.get(id)}));
        },
      });
    },
  };
  return {db,sends,
    seed({uids=[],rows=[],error}={}){
      members=uids;profiles=new Map(rows);problem=error;sends.length=0;
    },
    provider:{async sendEachForMulticast(message){
      sends.push(message);
      const responses=message.tokens.map((_,index)=>({success:true,messageId:"mock-"+index}));
      return {responses,successCount:responses.length,failureCount:0};
    }},
  };
});
vi.mock("firebase-admin",()=>({default:{
  initializeApp:()=>({}),credential:{cert:()=>({})},
  firestore:()=>fixture.db,messaging:()=>fixture.provider,
}}));
vi.mock("../config/env.js",()=>({env:{firebaseServiceAccountJson:"{}"}}));
import {sendToTokens} from "./fcm.js";

function seed(){
  fixture.seed({uids:["rayong","tombstone"],rows:[
    ["rayong",{active:true,fcmToken:" MOCK-shared "}],
    ["tombstone",{active:false,fcmToken:"MOCK-retained"}],
    ["legacy-duplicate",{active:true,fcmToken:"MOCK-shared"}],
    ["legacy-safe",{active:true,fcmToken:"MOCK-safe"}],
  ]});
}
afterEach(()=>fixture.seed());
describe("actual FCM boundary with fake provider",()=>{
  for(const [label,payload] of [
    ["Direct",{type:"direct",url:"/"}],["Group",{type:"announcement"}],["Broadcast",{target:"all"}],
    ["Daily",{type:"daily_reminder"}],["Room open",{type:"room_preparation"}],
    ["Room close",{type:"room_closing"}],["DL",{type:"dl_duty",url:"/my-assignments"}],
  ]) test(label+" filters shared and retained tokens and preserves single Bangkok outcome",async()=>{
    seed();
    const result=await sendToTokens(["MOCK-shared","MOCK-safe","MOCK-retained"],"QA","mock",payload);
    expect(fixture.sends).toHaveLength(1);
    expect(fixture.sends[0]).toMatchObject({tokens:["MOCK-safe"],data:{...payload,title:"QA",body:"mock"}});
    expect(result.responses.map(r=>r.success)).toEqual([false,true,false]);
    expect(result.responses[2].error.code).toBe("messaging/campus-policy");
  });
});
test("all blocked tokens give a positional failure list, zero provider calls",async()=>{
  seed();
  const response=await sendToTokens(["MOCK-retained","MOCK-shared"],"QA","mock");
  expect(response).toMatchObject({successCount:0,failureCount:2});
  expect(fixture.sends).toHaveLength(0);
});
test("confirmed empty roster preserves legacy behavior",async()=>{
  fixture.seed();
  expect((await sendToTokens(["MOCK-legacy"],"QA","mock")).successCount).toBe(1);
  expect(fixture.sends[0].tokens).toEqual(["MOCK-legacy"]);
});
test("missing unverified member profile refuses send",async()=>{
  fixture.seed({uids:["unknown"]});
  await expect(sendToTokens(["MOCK-legacy"],"QA","mock")).rejects.toThrow("scope unavailable");
  expect(fixture.sends).toHaveLength(0);
});
test("over-cap refuses send",async()=>{
  fixture.seed({uids:Array.from({length:33},(_,i)=>"fixture-"+i)});
  await expect(sendToTokens(["MOCK-legacy"],"QA","mock")).rejects.toThrow("scope unavailable");
  expect(fixture.sends).toHaveLength(0);
});
for(const error of ["query","profile"])test(error+" unavailable refuses send",async()=>{
  fixture.seed({uids:["unknown"],error});
  await expect(sendToTokens(["MOCK-legacy"],"QA","mock")).rejects.toThrow("authority unavailable");
  expect(fixture.sends).toHaveLength(0);
});
