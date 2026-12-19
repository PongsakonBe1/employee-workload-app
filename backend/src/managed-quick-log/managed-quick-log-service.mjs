import {createHash} from "node:crypto";
import {MANAGED_IDS,listManagedQuickLogs,openManagedQuickLog,recheckManagedQuickLog,nextManagedVisibility} from "./managed-quick-log.mjs";
const ident=x=>typeof x==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const requestId=x=>typeof x==="string"&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x);
const text=(x,size)=>typeof x==="string"&&x.length<=size&&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(x);
const shape=(o,fields)=>o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).length===fields.length&&fields.every(k=>Object.hasOwn(o,k));
const result=(status,body)=>({status,body});
const hash=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const doc=(db,c,id)=>db.collection(c).doc(id);
const config=(db,id)=>doc(db,"managedQuickLogTemplates",id);
const data=s=>s.exists?s.data():null;
const selFields=["templateId","revision","actorId","campus","templateVersion"];
const schemas={list:[],open:["templateId"],save:["selection","requestId","recipient","comment","indices"],manage:[],settings:["templateId","revision","scope","active","globalTemplateId"]};
const fmt=new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Bangkok",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const dayFields=when=>{const p=Object.fromEntries(fmt.formatToParts(when).map(x=>[x.type,x.value]));return {date:[p.year,p.month,p.day].join("-"),time:p.hour+":"+p.minute};};
async function readActor(tx,db,t) {
  const [profile, m, g] = await Promise.all(["users","campusMemberships","managedQuickLogStaff"].map(c=>tx.get(doc(db,c,t.uid))));
  const p=data(profile), member=data(m), grant=data(g);
  if(p?.active!==true||p.email!==t.email||!["staff","admin","superadmin"].includes(p.role))return null;
  const actor={uid:t.uid,role:p.role,verified:true,active:true, employeeDisplayName:p.displayName||p.nickname||(typeof p.fullName==="string"?p.fullName.split(" ")[0]:""),employeeNickname:p.nickname||"",employeeFullName:p.fullName||""};
  if(m.exists) {
    if(grant?.active!==true||grant.campus!=="rayong"||member?.active!==true||member.campus!=="rayong"||
       member.role!=="staff"||p.role!=="staff"||member.email!==t.email)return null;
    const pilot=data(await tx.get(doc(db,"campusPilots","rayong")));
    return pilot?.active===true&&pilot.uid===t.uid?{...actor,campus:"rayong"}:null;
  }
  if(p.role==="superadmin")return actor;
  return grant?.active===true&&grant.campus==="bangkok"&&(!p.campus||p.campus==="bangkok")?{...actor,campus:"bangkok"}:null;
}
async function definition(tx,db,id){
  if(!ident(id))return null;
  const snap=await tx.get(doc(db,"globalTemplates",id)), r=data(snap), time=snap.updateTime;
  if(!Number.isSafeInteger(time?.seconds)||!Number.isSafeInteger(time?.nanoseconds)||
     r?.isActive!==true||r.isSmart||r.equipment||r.room||
     (r.department!=null)||!text(r.name,160)||!r.name.trim()||
     /(^|\s)DL(\s|$)|Digital Literacy|เปิดห้อง|ปิดห้อง|ยืม|คืนอุปกรณ์/i.test(r.name+" "+r.minorTask)||
     !text(r.mainDuty??"",200)||!text(r.dutyGroup??"",50)||!text(r.comment??"",2000)) return null;
  const base={name:r.name,mainDuty:r.mainDuty??"",dutyGroup:r.dutyGroup??"",comment:r.comment??"",requireRecipient:r.requireRecipient===true,requireComment:r.requireComment===true,minorTask:r.minorTask??""};
  const seal = fields => ({...fields,version:hash(fields),usageCount:Number.isSafeInteger(r.usageCount)&&r.usageCount>=0?r.usageCount:0});
  if(r.isCombo===true){
    if(!Array.isArray(r.comboItems)||r.comboItems.length<1||r.comboItems.length>20)return null;
    const items=r.comboItems.map(i=>i&&text(i.name,160)&&i.name.trim()&&text(i.minorTask,200)&&i.minorTask.trim()&&
      text(i.comment??"",2000)&&text(i.mainDuty??"",200)&&text(i.dutyGroup??"",50)&&
      !i.room&&!i.equipment&&!i.equipmentCondition&&!i.equipmentNote&&
      !/(^|\s)DL(\s|$)|Digital Literacy|เปิดห้อง|ปิดห้อง|ยืม|คืนอุปกรณ์/i.test(i.name+" "+i.minorTask)?
      {name:i.name,minorTask:i.minorTask,mainDuty:i.mainDuty||base.mainDuty,dutyGroup:i.dutyGroup||base.dutyGroup||"main",comment:i.comment||""}:null);
    return items.every(Boolean)?seal({...base,items,checkbox:r.requireCheckbox===true,requireRecipient:r.requireRecipient!==false}):null;
  }
  return !r.requireCheckbox&&!r.comboItems?.length&&text(r.minorTask,200)&&r.minorTask.trim()?seal({...base,minorTask:r.minorTask}):null;
}
export function createManagedQuickLogService({getFirebase,enabled=()=>false,bindings=()=>null,now=()=>new Date(),timestamp}) {
  return async (op, auth, input)=>{
    if(enabled()!==true)return result(404);
        let approved;
    try { approved=bindings(); } catch { return result(404); }
    const keys=Object.keys(approved??{});
    if(!shape(approved,MANAGED_IDS)||!MANAGED_IDS.every(key=>ident(approved[key]))||
      new Set(MANAGED_IDS.map(key=>approved[key])).size!==MANAGED_IDS.length)return result(404);
const token=typeof auth==="string"&&auth.match(/^Bearer (\S+)$/i)?.[1];
    if(!token)return result(401);
    let firebase,t;
    try{firebase=await getFirebase();}catch{return result(503);}
    try{t=await firebase.auth().verifyIdToken(token,true);}catch{return result(401);}
    if(!ident(t?.uid)||typeof t.email!=="string"||t.email_verified!==true)return result(403);
    if(!Object.hasOwn(schemas,op)||!shape(input,schemas[op]))return result(400);
    const db=firebase.firestore();
    try{return await db.runTransaction(async tx=>{
      if(enabled()!==true)return result(404);
      const control=data(await tx.get(doc(db,"managedQuickLogControl","current")));
      if(typeof control?.active!=="boolean"||!Array.isArray(control.templateIds)||control.templateIds.length!==keys.length||
        new Set(control.templateIds).size!==keys.length||!keys.every(key=>control.templateIds.includes(approved[key])))return result(404);
      if(!control.active&&op!=="manage"&&op!=="settings")return result(404);
      const actor=await readActor(tx,db,t);
      if(!actor)return result(403);
      if(op==="list"||op==="manage"){
        if((op==="list")!==(actor.role==="staff"))return result(403);
        const rows=(await Promise.all(keys.map(key=>tx.get(config(db,key))))).map(data).map(row=>row&&approved[row.id]===row.globalTemplateId?row:null);
        if(op==="manage"){
          return result(200,{canBind:actor.role==="superadmin",campus:actor.campus??null,records:keys.map(key=>{
            const r=rows.find(d=>d?.id===key);
            if(!r)return {id:key,revision:0,editable:actor.role==="superadmin"};
            const show=actor.role==="superadmin"||r.scope===actor.campus||(r.active&&r.scope==="both");
            return show?{id:key,revision:r.revision,scope:r.scope,active:r.active,globalTemplateId:r.globalTemplateId,editable:true}:
              {id:key,revision:r.revision,editable:false};
          })});
        }
        const list=listManagedQuickLogs({enabled:true,actor,records:rows});
        if(list.kind!=="managed")return result(403);
        const items=await Promise.all(list.items.map(async ({templateId,revision})=>{
          const r=rows.find(x=>x?.id===templateId), f=await definition(tx,db,r.globalTemplateId);
          return f?{id:templateId,globalTemplateId:r.globalTemplateId,revision,name:f.name,minorTask:f.minorTask,requireCheckbox:f.checkbox??false,requireRecipient:f.requireRecipient,requireComment:f.requireComment,comboCount:f.items?.length??null}:null;
        }));
        return enabled()===true?result(200,{items:items.filter(Boolean)}):result(404);
      }
      const key=op==="save"?input.selection?.templateId:input.templateId;
      if(!keys.includes(key))return result(400);
      const ref=config(db,key), current=data(await tx.get(ref));
      if(op==="settings"){
        if(!["admin","superadmin"].includes(actor.role)||(!ident(input.globalTemplateId)||approved[key]!==input.globalTemplateId))return result(403);
        if(actor.role==="admin"&&current?.globalTemplateId!==input.globalTemplateId)return result(403);
        const decision=nextManagedVisibility({enabled:true,actor,templateId:key,current,expectedRevision:input.revision,
          desired:{scope:input.scope,active:input.active}});
        if(decision.kind==="denied")return result(decision.code==="stale-selection"?409:decision.code==="invalid-settings"?400:403);
        if(!await definition(tx,db,input.globalTemplateId))return result(422);
        const others=(await Promise.all(keys.filter(x=>x!==key).map(x=>tx.get(config(db,x))))).map(data);
        if(others.some(x=>x?.globalTemplateId===input.globalTemplateId))return result(409);
        if(decision.kind==="unchanged"&&current?.globalTemplateId===input.globalTemplateId)return result(200,{revision:current.revision});
        const next=decision.next??{id:key,scope:input.scope,active:input.active,revision:(current?.revision??0)+1};
        if(!Number.isSafeInteger(next.revision))return result(409);
        if(enabled()!==true)return result(404);
        tx.set(ref,{...next,globalTemplateId:input.globalTemplateId,updatedBy:t.uid,updatedAt:timestamp()});
        return result(200,{revision:next.revision});
      }
      if(!current||approved[key]!==current.globalTemplateId)return result(404);
      if(op==="open"){
        const selection=openManagedQuickLog({enabled:true,actor,templateId:key,current});
        if(selection.kind!=="managed")return result(404);
        const f=await definition(tx,db,current.globalTemplateId);
        return f&&enabled()===true?result(200,{template:{id:key,name:f.name,requireRecipient:f.requireRecipient,requireComment:f.requireComment,checkbox:f.checkbox??false,items:f.items?.map(item=>item.name)??null},
          selection:{...selection.selection,templateVersion:f.version}}):result(404);
      }
      if(!shape(input.selection,selFields)||!requestId(input.requestId)||!text(input.recipient,200)||!text(input.comment,2000))return result(400);
      const recheck=recheckManagedQuickLog({enabled:true,actor,selection:input.selection,current});
      if(recheck.kind!=="managed")return result(recheck.code==="stale-selection"?409:404);
      const f=await definition(tx,db,current.globalTemplateId);
      if(!f||f.version!==input.selection.templateVersion)return result(409);
      const recipient=input.recipient.trim(),comment=input.comment.trim();
      const indices=Array.isArray(input.indices)?[...input.indices]:null;
      if(!indices||indices.length>20||new Set(indices).size!==indices.length||
        indices.some(i=>!Number.isInteger(i)||i<0||!f.items?.[i])||
        (f.items&&(!indices.length||(!f.checkbox&&indices.length!==f.items.length)||comment))||
        (!f.items&&indices.length))return result(422);
      indices.sort((a,b)=>a-b);
      if((f.requireRecipient&&!recipient)||(f.requireComment&&!comment))return result(422);
      const write=hash([actor.uid,input.requestId]);
      const receipt=doc(db,"managedQuickLogReceipts",write), signature=hash([key,current.revision,f.version,actor.campus,recipient,comment,indices]);
      const prior=data(await tx.get(receipt));
      if(prior)return prior.signature===signature?result(200,prior.response??{id:write}):result(409);
      if(enabled()!==true)return result(404);
      const common={...dayFields(now()),employeeId:t.uid,minorTask:f.minorTask,recipient,comment:comment||f.comment,createdAt:timestamp()};
      const logs=actor.campus==="rayong"?doc(db,"campuses","rayong").collection("worklogs"):db.collection("worklogs");
      if(f.items){
        const ids=indices.map(index=>hash([write,index]));
        indices.forEach((index,i)=>{
          const item=f.items[index], row={...common,minorTask:item.minorTask,comment:item.comment||(f.checkbox?"จาก Combo: "+f.name:"")};
          tx.create(logs.doc(ids[i]),actor.campus==="rayong"?{...row,source:"quick"}:{
            ...row,employeeDisplayName:actor.employeeDisplayName,employeeNickname:actor.employeeNickname,
            employeeFullName:actor.employeeFullName,dutyGroup:item.dutyGroup,mainDuty:item.mainDuty,
            status:"บันทึกแล้ว",templateId:current.globalTemplateId,comboItemName:item.name,
            ...(f.checkbox?{comboItemIndex:index,comboGroupId:current.globalTemplateId+"_"+write,isFromComboCheckbox:true}:{}),
            resourceKeys:[],resourceConditionKeys:[],resourceRecordedAt:null
          });
        });
        const response={id:write,ids,count:ids.length};
        if(actor.campus==="bangkok"){
          const count=ids.length;
          const details=f.checkbox?("Combo checkbox log: "+f.name+" ("+count+"/"+f.items.length+" งาน)"):("Combo log: "+f.name+" ("+count+" งาน)");
          const targetUser=f.checkbox?{templateId:current.globalTemplateId,selectedCount:count,totalCount:f.items.length}:
            {templateId:current.globalTemplateId,comboSize:count};
          tx.create(doc(db,"systemLogs","managedQuickLog_"+write),{timestamp:timestamp(),userId:t.uid,
            userEmail:t.email,userName:t.name||t.email,action:"WORKLOG_CREATE",details,targetUser,type:"action",origin:"managed-quick-log"});
        }
        tx.create(receipt,{signature,response,createdAt:timestamp()});
        if(f.usageCount<Number.MAX_SAFE_INTEGER)tx.update(doc(db,"globalTemplates",current.globalTemplateId),{usageCount:f.usageCount+1,lastUsedAt:timestamp()});
        return result(201,response);
      }
      tx.create(logs.doc(write),actor.campus==="rayong"?{...common,source:"quick"}:
        {...common,status:"บันทึกแล้ว",mainDuty:f.mainDuty,dutyGroup:f.dutyGroup,templateId:current.globalTemplateId,room:"",equipment:"",resourceKeys:[],resourceConditionKeys:[],resourceRecordedAt:null});
      tx.create(receipt,{signature,createdAt:timestamp()});
      return result(201,{id:write});
    });}catch{return result(503);}
  };
}
