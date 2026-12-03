import { describe, expect, it } from "vitest";
import { addDlPreviewPerson, dlDate, dlNameKey, dlTableGeometry, dlTableGeometries, parseDlTimeCell, planDlImport } from "./dlImageImport";
const people=[{id:"a"},{id:"b"},{id:"c"}],mapping={alpha:"a",beta:"b",gamma:"c"};
const options={people,mapping,participants:75,semester:"2/2569"},empty={rules:[],events:[]};
const row=(id="one",patch={})=>({id,selected:true,date:"2026-11-03",start:"09:00",end:"10:30",proctorKeys:["alpha","beta","gamma"],...patch});
describe("tab-local reviewed proctor roster",()=>{
 it("creates a reviewed identity without mutating anonymous fixtures",()=>{const roster=[{id:"demo-a",label:"เจ้าหน้าที่ตัวอย่าง A"}],before=JSON.stringify(roster);const result=addDlPreviewPerson(roster," ผู้คุมทดลอง   ก ","temporary-1");expect(result.person).toEqual({id:"temporary-1",label:"ผู้คุมทดลอง ก",temporary:true});expect(result.people).toHaveLength(2);expect(JSON.stringify(roster)).toBe(before);});
 it("reuses an exact normalized identity instead of creating duplicates",()=>{const roster=[{id:"temporary-1",label:"Staff A",temporary:true}];const result=addDlPreviewPerson(roster," staff\u200bA ","temporary-2");expect(result.people).toBe(roster);expect(result.person.id).toBe("temporary-1");});
 it("never merges similar first names or different nicknames",()=>{let roster=[];for(const [i,name] of ["ผู้คุมทดลอง ก","ผู้คุมทดลอง กข","ผู้คุมทดลอง ก (หนึ่ง)","ผู้คุมทดลอง ก (สอง)"].entries())roster=addDlPreviewPerson(roster,name,`temporary-${i}`).people;expect(roster).toHaveLength(4);expect(new Set(roster.map(p=>p.id)).size).toBe(4);});
 it("rejects blank, invisible-only, oversized and control-character names",()=>{for(const name of ["","  ","\u200b","x".repeat(101),"Staff\u0000A"])expect(addDlPreviewPerson([],name,"temporary-1").error).toBeTruthy();});
 it("rejects missing or colliding temporary IDs",()=>{expect(addDlPreviewPerson([],"Staff A","").error).toBeTruthy();expect(addDlPreviewPerson([{id:"taken",label:"Staff B"}],"Staff A","taken").error).toBeTruthy();});
 it("uses reviewed IDs in the import and rejects a repeated identity within a round",()=>{let roster=[];for(const [i,name] of ["Staff A","Staff B","Staff C"].entries())roster=addDlPreviewPerson(roster,name,`temporary-${i}`).people;const result=planDlImport([row()],{...options,people:roster,mapping:{alpha:"temporary-0",beta:"temporary-1",gamma:"temporary-2"}},empty);expect(result.issues).toEqual([]);expect(result.events[0].proctors).toEqual(roster.map(p=>p.id));expect(JSON.stringify(result.events)).not.toContain("Staff");expect(planDlImport([row()],{...options,people:roster,mapping:{alpha:"temporary-0",beta:"temporary-0",gamma:"temporary-2"}},empty).events).toEqual([]);});
});
describe("DL image date and cell parsing",()=>{
 it("converts short/full Buddhist years, CE and Thai digits without host locale",()=>{for(const source of ["3/11/69","03/11/2569","3/11/2026","๓/๑๑/๖๙"])expect(dlDate(source)).toBe("2026-11-03");});
 it("rejects impossible and incomplete dates",()=>{for(const source of ["31/11/69","29/2/2569","3/11","69-11-03"])expect(dlDate(source)).toBe("");});
 it("keeps both rounds and their actual afternoon time",()=>{const rows=parseDlTimeCell("3/11/69 เวลา 09.00 - 10.30\n3/11/69 เวลา 13.00 - 15.00");expect(rows.map(x=>[x.date,x.start,x.end])).toEqual([["2026-11-03","09:00","10:30"],["2026-11-03","13:00","15:00"]]);});
 it("supports an explicit evening without inventing other rounds",()=>{const rows=parseDlTimeCell("3/11/69 17:00–18:30");expect(rows).toHaveLength(1);expect(rows[0].start).toBe("17:00");expect(rows[0].end).toBe("18:30");});
 it("normalizes explicit compact time digits and flags the recovery",()=>{const [r]=parseDlTimeCell("18/11/69 1330 -15 00");expect(r).toMatchObject({start:"13:30",end:"15:00",timeRecovered:true});});
 it("retains incomplete cells for review instead of silently dropping them",()=>{expect(parseDlTimeCell("unreadable")[0]).toMatchObject({date:"",start:"",end:""});expect(parseDlTimeCell("3/11/69")[0].date).toBe("2026-11-03");});
 it("does not shift a later time into an earlier unreadable dated entry",()=>{const rows=parseDlTimeCell("3/11/69 09.00-10.300\n4/11/69 17.00-18.30");expect(rows.map(r=>[r.date,r.start])).toEqual([["2026-11-03",""],["2026-11-04","17:00"]]);});
 it("uses a second reading only at the same dated position and flags it for review",()=>{const rows=parseDlTimeCell("3/11/69 09.00-10.300\n3/11/69 17.00-18.30","3/11/69 09.00-10.30\n3/11/69 unreadable");expect(rows[0]).toMatchObject({start:"09:00",timeRecovered:true});expect(rows[1].start).toBe("17:00");expect(parseDlTimeCell("3/11/69 unreadable","4/11/69 09.00-10.30")[0].start).toBe("");});
 it("applies a single explicit date to multiple times within the same cell only",()=>{const rows=parseDlTimeCell("3/11/69 09.00-10.30\n17.00-18.30");expect(rows.map(x=>x.date)).toEqual(["2026-11-03","2026-11-03"]);});
 it("normalizes name spacing while preserving distinct name spellings",()=>{expect(dlNameKey(" ตัวอย่าง\u200b A ")).toBe(dlNameKey("ตัวอย่างA"));expect(dlNameKey("ตัวอย่างA")).not.toBe(dlNameKey("ตัวอย่างB"));});
});
describe("DL import transaction planning",()=>{
 it("plans distinct rounds with 75 per round, two rooms and explicit mapped identities",()=>{const r=planDlImport([row(),row("two",{start:"17:00",end:"18:30"})],options,empty);expect(r.issues).toEqual([]);expect(r.events).toHaveLength(2);expect(r.events[0]).toMatchObject({participants:75,rooms:["406","407"],proctors:["a","b","c"],kind:"dl",repeat:"none"});});
 it("plans exactly two reviewed proctors from a two-column image",()=>{const result=planDlImport([row("one",{proctorKeys:["alpha","beta"]})],options,empty);expect(result.issues).toEqual([]);expect(result.events[0].proctors).toEqual(["a","b"]);});
 it("uses the existing 40-person room threshold",()=>{expect(planDlImport([row()],{...options,participants:40},empty).events[0].rooms).toEqual(["406"]);expect(planDlImport([row()],{...options,participants:41},empty).events[0].rooms).toEqual(["406","407"]);});
 it("requires all recognized assignments to be reviewed",()=>{const r=planDlImport([row()],{...options,mapping:{alpha:"a"}},empty);expect(r.events).toEqual([]);expect(r.issues[0]).toMatchObject({field:"proctors",id:"one"});});
 it("permits explicit per-round corrections and an explicitly empty source slot",()=>{const r=planDlImport([row("one",{manualProctors:["a","b","none"]})],{...options,mapping:{}},empty);expect(r.events[0].proctors).toEqual(["a","b"]);});
 it("rejects unknown IDs, all-empty slots and duplicate people within a round",()=>{for(const ids of [["unknown"],["none","none"],["a","a","b"],["a",""]])expect(planDlImport([row("one",{manualProctors:ids})],options,empty).events).toEqual([]);});
 it("validates participant count, semester and time boundaries atomically",()=>{for(const count of [0,1.5,"abc",10001])expect(planDlImport([row()],{...options,participants:count},empty).events).toEqual([]);expect(planDlImport([row()],{...options,semester:"wrong"},empty).events).toEqual([]);for(const times of [{start:"09:00",end:"08:00"},{start:"99:00",end:"10:30"},{date:"2026-02-30"}])expect(planDlImport([row("one",times)],options,empty).events).toEqual([]);});
 it("targets the missing start field and rejects numeric exponent input",()=>{expect(planDlImport([row("one",{start:""})],options,empty).issues[0].field).toBe("start");expect(planDlImport([row()],{...options,participants:"1e2"},empty).events).toEqual([]);});
 it("blocks duplicates within the batch and conflicts with existing events",()=>{expect(planDlImport([row(),row("two")],options,empty).issues[0]).toMatchObject({id:"two",field:"conflict",existing:false});const existing={rules:[],events:[{...row("existing"),rooms:["407"],title:"Existing fixture"}]};expect(planDlImport([row()],options,existing).issues[0].existing).toBe(true);});
 it("detects recurring classroom conflicts and permits touching boundaries",()=>{const data={events:[],rules:[{id:"course",title:"Fixture course",weekday:1,validFrom:"2026-11-01",validTo:"2026-11-30",start:"09:00",end:"10:00",rooms:["406"],semester:"2/2569"}]};expect(planDlImport([row()],options,data).events).toEqual([]);expect(planDlImport([row("late",{start:"10:00"})],options,data).issues).toEqual([]);});
 it("ignores deselected invalid rounds, and rejects empty selection",()=>{expect(planDlImport([row(),row("bad",{selected:false,date:"",proctorKeys:[]})],options,empty).events).toHaveLength(1);expect(planDlImport([row("skip",{selected:false})],options,empty).issues[0].field).toBe("selection");});
 it("bounds date ranges instead of throwing during calendar expansion",()=>{const r=planDlImport([row(),row("far",{date:"2030-11-03"})],options,empty);expect(r.events).toEqual([]);expect(r.issues[0].field).toBe("date");});
 it("keeps issue IDs aligned when an earlier row is invalid",()=>{const r=planDlImport([row("bad",{date:""}),row("first"),row("duplicate")],options,empty);expect(r.issues.find(x=>x.field==="conflict").id).toBe("duplicate");});
 it("does not mutate inputs or persist OCR source names/text",()=>{const rows=[row("one",{sourceTimeText:"fixture source",privateName:"fixture identity"})],before=JSON.stringify(rows);const result=planDlImport(rows,options,empty);expect(JSON.stringify(rows)).toBe(before);expect(JSON.stringify(result.events)).not.toContain("fixture");});
 it("bounds the import batch size",()=>{expect(planDlImport(Array.from({length:101},(_,i)=>row(String(i))),options,empty).events).toEqual([]);});
});
describe("ruled DL table detection",()=>{
 function image({columns=[10,80,130,180,230],second=false,secondColumns=columns,divider=0}={}){
  const width=240,height=240,data=new Uint8ClampedArray(width*height*4).fill(255);
  const line=(x,y,shade=0)=>{const i=(y*width+x)*4;data[i]=data[i+1]=data[i+2]=shade;};
  for(const y of [30,50,90,130,...(second?[165,205]:[])])for(let x=10;x<=230;x++)line(x,y,y===90?divider:0);
  for(const x of columns){
   for(let y=x===10||x===230||x===80?30:50;y<=130;y++)line(x,y);
  }
  if(second)for(const x of secondColumns)for(let y=165;y<=205;y++)line(x,y);
  return {width,height,data};
 }
 it("separates a merged header and three proctor cells per body row",()=>{const g=dlTableGeometry(image());expect(g.columns).toEqual([10,80,130,180,230]);expect(g.rows).toEqual([{top:50,bottom:90},{top:90,bottom:130}]);});
 it("accepts two proctor columns and preserves a faint gray row boundary",()=>{const g=dlTableGeometry(image({columns:[10,80,150,230],divider:155}));expect(g.columns).toEqual([10,80,150,230]);expect(g.rows).toEqual([{top:50,bottom:90},{top:90,bottom:130}]);});
 it("separates a headerless staff row under a student table with the same column bounds",()=>{const source=image({columns:[10,80,150,230],second:true});const tables=dlTableGeometries(source);expect(tables.map(t=>t.rows)).toEqual([[{top:50,bottom:90},{top:90,bottom:130}],[{top:165,bottom:205}]]);expect(()=>dlTableGeometry(source)).toThrow("พบหลายตาราง");});
 it("keeps the two student slots and three staff slots in separate sections",()=>{
  const columns=[10,80,150,230],secondColumns=[10,80,130,180,230];
  const tables=dlTableGeometries(image({columns,second:true,secondColumns}));
  expect(tables.map(table=>[table.columns,table.rows])).toEqual([
   [columns,[{top:50,bottom:90},{top:90,bottom:130}]],
   [secondColumns,[{top:165,bottom:205}]],
  ]);
 });
 function headerlessImage(rowLines,{splitStart=rowLines[0],columns=[20,220,350,460]}={}){
  const width=480,height=260,data=new Uint8ClampedArray(width*height*4).fill(255);
  const line=(x,y)=>data.fill(0,(y*width+x)*4,(y*width+x)*4+3);
  for(const y of rowLines)for(let x=columns[0];x<=columns.at(-1);x++)line(x,y);
  for(const x of columns)for(let y=x===columns.at(-2)?splitStart:rowLines[0];y<=rowLines.at(-1);y++)line(x,y);
  return {width,height,data};
 }
 it.each([
  [[32,82,132]],
  [[32,82,132,182]],
  [[32,64,114,164]],
  [[32,112,152,192]],
  [[32,42,92,142]],
 ])("keeps every row in a headerless two-proctor grid at %j", rowLines=>{
  const geometry=dlTableGeometry(headerlessImage(rowLines));
  expect(geometry.columns).toEqual([20,220,350,460]);
  expect(geometry.rows).toEqual(rowLines.slice(0,-1).map((top,index)=>({top,bottom:rowLines[index+1]})));
  expect(geometry.reviewFirstRow).toBe(true);
 });
 it("keeps the first row for review when a partial divider makes the grid ambiguous",()=>{
  const geometry=dlTableGeometry(headerlessImage([32,112,152,192],{splitStart:62}));
  expect(geometry.columns).toEqual([20,220,350,460]);
  expect(geometry.rows[0]).toEqual({top:32,bottom:112});
  expect(geometry.rows).toHaveLength(3);
  expect(geometry.reviewFirstRow).toBe(true);
 });
 it("retains a visible first row and all three slots when one divider starts in the second row",()=>{
  const columns=[20,220,300,380,460];
  const geometry=dlTableGeometry(headerlessImage([32,112,152,192],{splitStart:112,columns}));
  expect(geometry.columns).toEqual(columns);
  expect(geometry.rows[0]).toEqual({top:32,bottom:112});
  expect(geometry.rows).toHaveLength(3);
  expect(geometry.reviewFirstRow).toBe(true);
 });
 it("rejects one proctor column instead of guessing",()=>{expect(()=>dlTableGeometry(image({columns:[10,80,230]}))).toThrow();});
 it("rejects blank images and invalid buffer dimensions",()=>{const blank=image();blank.data.fill(255);expect(()=>dlTableGeometry(blank)).toThrow();expect(()=>dlTableGeometry({width:100,height:100,data:[]})).toThrow();});
});
