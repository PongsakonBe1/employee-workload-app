const project = "labboy-workload-app-staging";
const allowed = new Set(["users","campusMemberships","settings","dlExamSchedules"]);
export function scopedTodayQaDb(db, run) {
  if (db?.projectId !== project || !/^today-[a-f0-9]{20}$/.test(run)) throw new Error("Unexpected Today QA data scope");
  const parent = db.collection("todayQaRuns").doc(run);
  return Object.freeze({
    collection(name) { if(!allowed.has(name)) throw new Error("Unexpected Today QA collection");return parent.collection(name); },
    runTransaction(fn, options) { if(options?.readOnly!==true)throw new Error("Today QA requires a read-only transaction");return db.runTransaction(fn, options); },
  });
}
